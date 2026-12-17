/**
 * Lógica pura de música de fondo por tensión + ducking (migración de las
 * Fases 3–4 de bardoStudio): las pistas se repiten cubriendo la duración de
 * la voz, se ELIGE pista según la banda de tensión de cada momento (calma,
 * misterio, batalla…), la ganancia sigue los bloques de la curva y baja donde
 * hay voz (ducking). Todo como elementos de mezcla del plan estándar.
 *
 * Nivel: `gananciaMusicaDb` es RELATIVA a la voz (dB por debajo de su RMS),
 * y `ajusteDb` de cada pista la homogeneiza con la voz; así la música queda
 * de fondo aunque las pistas estén masterizadas más altas que la grabación.
 */

import { comoTension } from './tension';
import type { TensionV1 } from './tension';

/** Pista musical candidata: id, duración, banda de tensión y ajuste de nivel. */
export interface PistaMusicalCandidata {
  id: string;
  duracionMs: number;
  /** Banda de tensión [min, max] (0–100) en la que encaja la pista. */
  bandaTension: [number, number];
  /**
   * Ajuste de nivel propio de la pista (dB) para homogeneizarla con la voz
   * (ver `gananciaMusicaRelativaDb`). Opcional: 0 si ya está a nivel.
   */
  ajusteDb?: number;
}

export interface ParametrosMusica {
  /** Volumen base de la música RELATIVO a la voz (dB, negativo = por debajo). */
  gananciaMusicaDb: number;
  /** Bajar la música bajo la voz. */
  ducking: boolean;
  /** Cuánto se baja la música con voz (dB, negativo). */
  gananciaDuckingDb: number;
  /** Crossfade entre bloques de tensión y en los bordes de ducking. */
  fundidoMs: number;
  /** Fundido de entrada/salida (ms) al cambiar de pista entre secciones. */
  crucePistasMs: number;
  /** Duración mínima (ms) de una sección antes de cambiar de pista. */
  duracionMinimaSeccionMs: number;
}

/** Un tramo de música con ganancia constante (los cambios de ganancia cortan). */
export interface TramoMusica {
  /** Posición en la mezcla final. */
  inicioMs: number;
  duracionMs: number;
  /** Offset dentro de la pista original (loop relativo a su sección). */
  offsetMs: number;
  gananciaDb: number;
  fundidoEntradaMs: number;
  fundidoSalidaMs: number;
  /** Pista que suena en este tramo (id de `PistaMusicalCandidata.id`). */
  pistaId: string;
}

/** Sección continua con una misma pista (cambia cuando cambia la tensión). */
export interface SeccionMusica {
  inicioMs: number;
  finMs: number;
  pistaId: string;
}

/** Extra de ganancia por punto de tensión (0..100 → dB). */
function extraPorTension(tension: number, rangoDb: number): number {
  return (tension / 100) * rangoDb;
}

/**
 * Ganancia efectiva (dB) para que la música suene `gananciaMusicaDb` dB por
 * debajo de la voz, sea cual sea el nivel de la pista: mide la diferencia
 * entre la sonoridad de la voz y la de la pista (RMS con compuerta, en dB) y
 * la suma. Si alguna medida no es finita (silencio absoluto) devuelve la
 * ganancia base: no hay nivel que alinear.
 */
export function gananciaMusicaRelativaDb(
  rmsVozDb: number,
  rmsPistaDb: number,
  gananciaMusicaDb: number,
): number {
  if (!Number.isFinite(rmsVozDb) || !Number.isFinite(rmsPistaDb)) {
    return gananciaMusicaDb;
  }
  return gananciaMusicaDb + (rmsVozDb - rmsPistaDb);
}

/** Distancia de una tensión a una banda [min, max] (0 si cae dentro). */
function distanciaABanda(tension: number, banda: [number, number]): number {
  const [min, max] = banda;
  if (tension < min) return min - tension;
  if (tension > max) return tension - max;
  return 0;
}

/**
 * Elige la pista cuya banda de tensión encaja mejor con `tension`: primero
 * las bandas que la contienen (la de centro más cercano) y, si ninguna la
 * contiene, la banda más próxima. Empate → la primera del catálogo.
 */
export function elegirPistaPorTension(
  tension: number,
  pistas: PistaMusicalCandidata[],
): PistaMusicalCandidata | null {
  let mejor: PistaMusicalCandidata | null = null;
  let mejorDistancia = Number.POSITIVE_INFINITY;
  let mejorCentro = Number.POSITIVE_INFINITY;
  for (const pista of pistas) {
    const distancia = distanciaABanda(tension, pista.bandaTension);
    const centro = Math.abs((pista.bandaTension[0] + pista.bandaTension[1]) / 2 - tension);
    if (distancia < mejorDistancia || (distancia === mejorDistancia && centro < mejorCentro)) {
      mejor = pista;
      mejorDistancia = distancia;
      mejorCentro = centro;
    }
  }
  return mejor;
}

/** Bloques de tensión contiguos que cubren [0, duracionVozMs]. */
function bloquesDeTension(
  curva: TensionV1,
  duracionVozMs: number,
): Array<{ inicioMs: number; finMs: number; tension: number }> {
  const puntos = [...curva.puntos].sort((a, b) => a.inicioMs - b.inicioMs);
  if (puntos.length === 0) {
    // Misma tensión base que usa la ganancia cuando la curva viene vacía.
    return [{ inicioMs: 0, finMs: duracionVozMs, tension: 40 }];
  }
  const bloques: Array<{ inicioMs: number; finMs: number; tension: number }> = [];
  const primero = puntos[0]!;
  if (primero.inicioMs > 0) {
    bloques.push({ inicioMs: 0, finMs: Math.min(duracionVozMs, primero.inicioMs), tension: primero.tension });
  }
  for (let i = 0; i < puntos.length; i += 1) {
    const inicioMs = Math.max(0, puntos[i]!.inicioMs);
    const siguienteMs = i + 1 < puntos.length ? puntos[i + 1]!.inicioMs : duracionVozMs;
    const finMs = Math.min(duracionVozMs, siguienteMs);
    if (finMs > inicioMs) {
      bloques.push({ inicioMs, finMs, tension: puntos[i]!.tension });
    }
  }
  return bloques;
}

/**
 * Divide [0, duracionVozMs] en secciones con una pista cada una según la
 * tensión. Cambiar de pista exige: (1) que la sección actual dure al menos
 * `duracionMinimaSeccionMs` y (2) que los bloques siguientes quieran otra
 * pista durante al menos ese mismo margen (evita saltos por un pico aislado).
 */
export function seleccionarSeccionesMusica(
  curva: TensionV1,
  duracionVozMs: number,
  pistas: PistaMusicalCandidata[],
  opciones: { duracionMinimaSeccionMs: number },
): SeccionMusica[] {
  if (duracionVozMs <= 0 || pistas.length === 0) return [];
  const bloques = bloquesDeTension(curva, duracionVozMs);
  if (bloques.length === 0) return [];
  const deseadas = bloques.map((bloque) => elegirPistaPorTension(bloque.tension, pistas)!.id);

  const secciones: SeccionMusica[] = [];
  let actual: SeccionMusica = { inicioMs: 0, finMs: bloques[0]!.finMs, pistaId: deseadas[0]! };
  for (let i = 1; i < bloques.length; i += 1) {
    const bloque = bloques[i]!;
    const deseada = deseadas[i]!;
    if (deseada === actual.pistaId) {
      actual.finMs = bloque.finMs;
      continue;
    }
    if (bloque.inicioMs - actual.inicioMs < opciones.duracionMinimaSeccionMs) {
      actual.finMs = bloque.finMs;
      continue;
    }
    // Persistencia: ¿los bloques siguientes mantienen otra pista el tiempo mínimo?
    let finPersistencia = bloque.finMs;
    let j = i + 1;
    while (j < bloques.length && deseadas[j] !== actual.pistaId) {
      finPersistencia = bloques[j]!.finMs;
      j += 1;
    }
    if (finPersistencia - bloque.inicioMs < opciones.duracionMinimaSeccionMs) {
      actual.finMs = bloque.finMs;
      continue;
    }
    secciones.push(actual);
    actual = { inicioMs: bloque.inicioMs, finMs: bloque.finMs, pistaId: deseada };
  }
  secciones.push(actual);
  return secciones;
}

/**
 * Planifica los tramos de música de toda la narración:
 *  - elige la pista de cada sección por la banda de tensión del catálogo;
 *  - la pista hace loop dentro de su sección y se funde al entrar/salir
 *    (`crucePistasMs`) para que el cambio de ambiente no sea un corte seco;
 *  - la ganancia sigue la tensión (+hasta 6 dB en los picos), parte de
 *    `gananciaMusicaDb` (relativa a la voz) más `ajusteDb` de la pista, y
 *    aplica `gananciaDuckingDb` en las ventanas con voz.
 */
export function planMusica(
  curva: TensionV1,
  duracionVozMs: number,
  pistas: PistaMusicalCandidata[],
  parametros: ParametrosMusica,
  /** Ventanas con voz [desdeMs, hastaMs] (para ducking), en orden. */
  ventanasVoz: Array<{ desdeMs: number; hastaMs: number }> = [],
): { tramos: TramoMusica[]; duracionTotalMs: number; secciones: SeccionMusica[] } {
  if (duracionVozMs <= 0 || pistas.length === 0) {
    return { tramos: [], duracionTotalMs: 0, secciones: [] };
  }

  const secciones = seleccionarSeccionesMusica(curva, duracionVozMs, pistas, {
    duracionMinimaSeccionMs: parametros.duracionMinimaSeccionMs,
  });
  const porId = new Map(pistas.map((pista) => [pista.id, pista]));

  // 1) Ganancia objetivo por instante: bloques de tensión interpolados.
  const puntos = [...curva.puntos].sort((a, b) => a.inicioMs - b.inicioMs);
  const gananciaEn = (ms: number, ajusteDb: number): number => {
    let tension = puntos.length > 0 ? puntos[0]!.tension : 40;
    for (const punto of puntos) {
      if (punto.inicioMs <= ms) tension = punto.tension;
      else break;
    }
    return parametros.gananciaMusicaDb + ajusteDb + extraPorTension(tension, 6);
  };
  const duckEn = (ms: number): boolean => {
    if (!parametros.ducking) return false;
    return ventanasVoz.some((v) => ms >= v.desdeMs && ms < v.hastaMs);
  };

  // 2) Un tramo por par de cortes consecutivos dentro de cada sección.
  const tramos: TramoMusica[] = [];
  for (let s = 0; s < secciones.length; s += 1) {
    const seccion = secciones[s]!;
    const pista = porId.get(seccion.pistaId);
    if (!pista) continue;
    const duracionPistaMs = Math.max(1, pista.duracionMs);
    const ajusteDb = pista.ajusteDb ?? 0;
    const esPrimeraSeccion = s === 0;
    const esUltimaSeccion = s === secciones.length - 1;

    const cortes = new Set<number>([seccion.inicioMs, seccion.finMs]);
    for (const punto of puntos) {
      if (punto.inicioMs > seccion.inicioMs && punto.inicioMs < seccion.finMs) cortes.add(punto.inicioMs);
    }
    for (const ventana of ventanasVoz) {
      const desde = Math.max(seccion.inicioMs, ventana.desdeMs - parametros.fundidoMs);
      const hasta = Math.min(seccion.finMs, ventana.hastaMs + parametros.fundidoMs);
      if (desde > seccion.inicioMs && desde < seccion.finMs) cortes.add(desde);
      if (hasta > seccion.inicioMs && hasta < seccion.finMs) cortes.add(hasta);
    }
    for (let ms = seccion.inicioMs + duracionPistaMs; ms < seccion.finMs; ms += duracionPistaMs) {
      cortes.add(ms);
    }
    const ordenados = [...cortes].sort((a, b) => a - b);

    for (let i = 0; i < ordenados.length - 1; i += 1) {
      const desdeMs = ordenados[i]!;
      const hastaMs = ordenados[i + 1]!;
      const duracionMs = hastaMs - desdeMs;
      if (duracionMs <= 0) continue;
      const centroMs = desdeMs + duracionMs / 2;
      const gananciaDb = duckEn(centroMs)
        ? gananciaEn(centroMs, ajusteDb) + parametros.gananciaDuckingDb
        : gananciaEn(centroMs, ajusteDb);
      const esInicioSeccion = i === 0;
      const esFinSeccion = i === ordenados.length - 2;
      const fundidoEntradaMs = esInicioSeccion
        ? Math.min(
            esPrimeraSeccion ? parametros.fundidoMs * 4 : parametros.crucePistasMs,
            duracionMs / 2,
          )
        : Math.min(parametros.fundidoMs, duracionMs / 2);
      const fundidoSalidaMs = esFinSeccion
        ? Math.min(
            esUltimaSeccion ? parametros.fundidoMs * 4 : parametros.crucePistasMs,
            duracionMs / 2,
          )
        : Math.min(parametros.fundidoMs, duracionMs / 2);
      tramos.push({
        inicioMs: desdeMs,
        duracionMs,
        offsetMs: (desdeMs - seccion.inicioMs) % duracionPistaMs,
        gananciaDb,
        fundidoEntradaMs,
        fundidoSalidaMs,
        pistaId: seccion.pistaId,
      });
    }
  }

  return { tramos, duracionTotalMs: duracionVozMs, secciones };
}

/**
 * Ventanas con voz a partir de la energía RMS de la voz (para el ducking):
 * recorre ventanas cortas y agrupa las que superan el umbral relativo.
 * Función pura sobre los valores RMS (testeable sin Web Audio).
 */
export function ventanasConVoz(
  rmsPorVentana: Float32Array | number[],
  ventanaMs: number,
  opciones?: { umbralRelativo?: number; paddingMs?: number },
): Array<{ desdeMs: number; hastaMs: number }> {
  if (rmsPorVentana.length === 0) return [];
  const umbralRelativo = opciones?.umbralRelativo ?? 0.06;
  const paddingMs = opciones?.paddingMs ?? 250;

  let maximo = 0;
  for (const valor of rmsPorVentana) maximo = Math.max(maximo, valor);
  if (maximo <= 0) return [];
  const umbral = maximo * umbralRelativo;

  const ventanas: Array<{ desdeMs: number; hastaMs: number }> = [];
  let abierta: number | null = null;
  for (let i = 0; i < rmsPorVentana.length; i += 1) {
    const conVoz = rmsPorVentana[i]! >= umbral;
    if (conVoz && abierta === null) abierta = i * ventanaMs;
    if (!conVoz && abierta !== null) {
      ventanas.push({ desdeMs: abierta, hastaMs: i * ventanaMs });
      abierta = null;
    }
  }
  if (abierta !== null) {
    ventanas.push({ desdeMs: abierta, hastaMs: rmsPorVentana.length * ventanaMs });
  }

  // Padding + fusión de ventanas que quedan pegadas.
  const conPadding = ventanas.map((v) => ({
    desdeMs: Math.max(0, v.desdeMs - paddingMs),
    hastaMs: v.hastaMs + paddingMs,
  }));
  const fusionadas: Array<{ desdeMs: number; hastaMs: number }> = [];
  for (const ventana of conPadding) {
    const ultima = fusionadas[fusionadas.length - 1];
    if (ultima && ventana.desdeMs <= ultima.hastaMs) {
      ultima.hastaMs = Math.max(ultima.hastaMs, ventana.hastaMs);
    } else {
      fusionadas.push({ ...ventana });
    }
  }
  return fusionadas;
}

/** Valida y tipa el contenido del puerto curva (tension/v1). */
export function validarCurva(contenido: unknown): TensionV1 | null {
  return comoTension(contenido);
}
