/**
 * Planificador del Modo Exprés: traduce una elección del usuario (preset de
 * acabado + módulos activos + narración subida) a un GRAFO REAL del motor
 * (nodos del catálogo, conectados de verdad). Así el resultado exprés se
 * puede abrir y refinar en el Modo Estudio, y la caché del motor reutiliza
 * el trabajo entre tejidos (la clave es de contenido, no de id de nodo).
 *
 * Cableado (alineamiento temporal documentado en ADR-017):
 *   fuente → limpieza (si activa) → [vozBase]
 *   transcripcion ← vozBase (las marcas de tiempo describen la voz base)
 *   sfx ← vozBase + transcripcion (efectos colocados sobre la voz base:
 *         quedan pegados a su palabra aunque después se corten muletillas)
 *   muletillas ← (mezcla de sfx | vozBase) + transcripcion (corta los
 *         tramos de muletilla; los efectos viven en palabras de contenido y
 *         viajan con su tramo conservado)
 *   tensión ← transcripcion (solo si música activa: la música la necesita)
 *   música ← última voz + curva (ducking + seguimiento de tensión)
 *   ganancia ← último audio (normaliza el pico al objetivo del preset)
 */

import { ErrorConfiguracion } from '@telar/motor';
import type { DefinicionNodo, InstanciaNodo, MetadatosActivo, RegistroNodos, ValorParametro } from '@telar/motor';
import { planSinMuletillas } from '@telar/nodos';
import type { TranscripcionV1 } from '@telar/nodos';
import type { ConfigApp } from '../config/esquema';

/** Módulos conmutables del Modo Exprés (todos activos por defecto). */
export interface ModulosExpres {
  limpieza: boolean;
  transcripcion: boolean;
  muletillas: boolean;
  sfx: boolean;
  musica: boolean;
  masterizado: boolean;
}

export type ClaveModuloExpres = keyof ModulosExpres;

/** Un módulo que necesita el backend local para funcionar. */
export const MODULOS_QUE_REQUIEREN_BACKEND: readonly ClaveModuloExpres[] = ['limpieza', 'transcripcion'];

/** Módulos que dejan de tener sentido sin transcripción (sus nodos la exigen). */
export const MODULOS_QUE_REQUIEREN_TRANSCRIPCION: readonly ClaveModuloExpres[] = [
  'muletillas',
  'sfx',
  'musica',
];

export type PresetExpres = ConfigApp['modoExpres']['presets'][number];

/** Una etapa visible del tejido (para el progreso honesto, nodo a nodo). */
export interface EtapaExpres {
  idNodo: string;
  titulo: string;
  detalle: string;
  /** Módulo responsable: el que se ofrece a desactivar si la etapa falla. */
  modulo: ClaveModuloExpres | null;
}

export interface PlanGrafoExpres {
  nodos: InstanciaNodo[];
  conexiones: { origen: { nodo: string; puerto: string }; destino: { nodo: string; puerto: string } }[];
  /** Nodo cuyo audio de salida es el episodio terminado. */
  idNodoFinal: string;
  /** Nodo de transcripción (si existe): su salida alimenta la vista del texto. */
  idNodoTranscripcion: string | null;
  etapas: EtapaExpres[];
}

export interface EntradaPlanExpres {
  /** Activo de la biblioteca con la narración subida. */
  activoVoz: string;
  /** Activo de música resuelto (ver resolverPistaMusical). Vacío si la música está inactiva. */
  idPistaMusical: string;
  /**
   * Id del dato transcripcion/v1 cargado por el usuario (JSON subido): si se
   * indica, el grafo usa `transcripcion-archivo` en vez de Whisper.
   */
  idTranscripcionSubida?: string | null;
  modulos: ModulosExpres;
  preset: PresetExpres;
}

/** Extrae el preset por id; falla con error tipado si la config no lo trae. */
export function presetExpres(config: ConfigApp, id: string): PresetExpres {
  const preset = config.modoExpres.presets.find((p) => p.id === id);
  if (!preset) {
    throw new ErrorConfiguracion({
      codigo: 'EXPRES_PRESET_INEXISTENTE',
      mensaje: `El preset «${id}» no está en modoExpres.presets.`,
      mensajeUsuario:
        `El acabado «${id}» no existe en la configuración. Revisa modoExpres.presets en ` +
        'packages/app/src/config/config.default.json.',
      reintentable: false,
    });
  }
  return preset;
}

/**
 * Nombre con el que se registra en la biblioteca la pista musical de ejemplo
 * del catálogo. Contrato COMPARTIDO entre `importarMusicaEjemplo` (que la
 * crea) y `resolverPistaMusical` (que la busca): si cambia, cambia aquí.
 */
export function nombrePistaMusicalEjemplo(nombre: string, ruta: string): string {
  const extension = /\.[a-z0-9]+$/i.exec(ruta)?.[0] ?? '.mp3';
  return `Música ejemplo — ${nombre}${extension}`;
}

/**
 * Resuelve la pista musical del catálogo a un activo real de la biblioteca.
 * Las pistas de ejemplo se importan al arrancar con `nombrePistaMusicalEjemplo`;
 * si el usuario borró la suya, se explica.
 */
export function resolverPistaMusical(
  activos: MetadatosActivo[],
  config: ConfigApp,
  idCatalogo: string,
): string | null {
  const entrada = config.catalogos.musica.find((p) => p.id === idCatalogo);
  if (!entrada) {
    throw new ErrorConfiguracion({
      codigo: 'EXPRES_MUSICA_FUERA_DE_CATALOGO',
      mensaje: `La música «${idCatalogo}» no está en catalogos.musica.`,
      mensajeUsuario:
        `El preset pide la música «${idCatalogo}», que no figura en el catálogo. Añádela en ` +
        'catalogos.musica de la configuración o elige otro acabado.',
      reintentable: false,
    });
  }
  const esperado = nombrePistaMusicalEjemplo(entrada.nombre, entrada.ruta);
  return activos.find((meta) => meta.nombre === esperado)?.id ?? null;
}

/** Parámetros completos de un nodo: los del preset sobre los defectos del catálogo. */
function parametrosDe(
  registro: RegistroNodos,
  tipo: string,
  overrides: Record<string, ValorParametro>,
): Record<string, ValorParametro> {
  const definicion = registro.obtener(tipo);
  if (!definicion) {
    throw new ErrorConfiguracion({
      codigo: 'EXPRES_NODO_FUERA_DE_CATALOGO',
      mensaje: `El nodo «${tipo}» no está en el catálogo.`,
      mensajeUsuario:
        `El Modo Exprés necesita el nodo «${tipo}», que no está registrado. Reinstala los nodos incluidos ` +
        '(packages/nodos).',
      reintentable: false,
    });
  }
  const parametros: Record<string, ValorParametro> = {};
  for (const parametro of definicion.parametros) {
    parametros[parametro.clave] = parametro.defecto;
  }
  return { ...parametros, ...overrides };
}

/** Construye la lista plana de etapas en orden de ejecución. */
function conEtapas(tipoPorId: Map<string, string>): EtapaExpres[] {
  const textos: Record<string, { titulo: string; detalle: string; modulo: ClaveModuloExpres | null }> = {
    'fuente-audio': {
      titulo: 'Tu narración',
      detalle: 'Prepara el audio que subiste',
      modulo: null,
    },
    'limpieza-ruido': {
      titulo: 'Limpieza de ruido',
      detalle: 'Elimina el ruido de fondo con FFmpeg (backend local)',
      modulo: 'limpieza',
    },
    'transcripcion-whisper': {
      titulo: 'Transcripción',
      detalle: 'Whisper escucha y anota cada palabra con su tiempo',
      modulo: 'transcripcion',
    },
    'transcripcion-archivo': {
      titulo: 'Transcripción',
      detalle: 'Reutiliza la transcripción cargada (se omite Whisper)',
      modulo: 'transcripcion',
    },
    'colocacion-sfx': {
      titulo: 'Efectos de sonido',
      detalle: 'Coloca ambientes donde la narración los nombra',
      modulo: 'sfx',
    },
    'eliminacion-muletillas': {
      titulo: 'Quitar muletillas',
      detalle: 'Corta «eh», «mmm»… y cierra los huecos con fundidos',
      modulo: 'muletillas',
    },
    'analisis-tension': {
      titulo: 'Curva de tensión',
      detalle: 'Mide dónde sube la historia (alimenta la música)',
      modulo: 'musica',
    },
    'asignacion-musica': {
      titulo: 'Música de fondo',
      detalle: 'Teje el ambiente con ducking bajo la voz',
      modulo: 'musica',
    },
    ganancia: {
      titulo: 'Masterizado',
      detalle: 'Normaliza el pico al nivel de publicación',
      modulo: 'masterizado',
    },
  };
  const etapas: EtapaExpres[] = [];
  for (const [idNodo, tipo] of tipoPorId) {
    const texto = textos[tipo];
    if (texto) {
      etapas.push({ idNodo, ...texto });
    }
  }
  return etapas;
}

/**
 * Planifica el grafo exprés. Puro y verificable: no toca el grafo vivo ni el
 * motor; solo describe qué montar. Las combinaciones imposibles fallan con
 * error tipado (la UI también las evita, pero la validación vive aquí).
 */
export function planificarGrafoExpres(registro: RegistroNodos, entrada: EntradaPlanExpres): PlanGrafoExpres {
  const { modulos, preset } = entrada;

  const dependen = MODULOS_QUE_REQUIEREN_TRANSCRIPCION.filter((clave) => modulos[clave]);
  if (!modulos.transcripcion && dependen.length > 0) {
    throw new ErrorConfiguracion({
      codigo: 'EXPRES_MODULOS_INCOMPATIBLES',
      mensaje: `Transcripción inactiva pero con módulos dependientes: ${dependen.join(', ')}.`,
      mensajeUsuario:
        `${dependen.map((c) => ETIQUETAS_MODULO[c]).join(', ')} necesita la transcripción. ` +
        'Actívala o desactiva esos módulos.',
      reintentable: false,
    });
  }
  if (modulos.musica && !preset.musica.variarPorTension && entrada.idPistaMusical.length === 0) {
    throw new ErrorConfiguracion({
      codigo: 'EXPRES_SIN_MUSICA_EN_BIBLIOTECA',
      mensaje: 'Música activa sin pista musical en la biblioteca.',
      mensajeUsuario:
        'La pista musical de ejemplo no está en la biblioteca (se importa al arrancar). Recarga la página ' +
        'o sube tu propia música y desactiva el módulo de música.',
      reintentable: false,
    });
  }

  const nodos: InstanciaNodo[] = [];
  const conexiones: PlanGrafoExpres['conexiones'] = [];
  const tipoPorId = new Map<string, string>();

  const crear = (tipo: string, posicion: { x: number; y: number }, overrides: Record<string, ValorParametro>): string => {
    const id = crypto.randomUUID();
    nodos.push({
      id,
      tipo,
      parametros: parametrosDe(registro, tipo, overrides),
      posicion,
      desactivado: false,
      creadoEn: Date.now(),
    });
    tipoPorId.set(id, tipo);
    return id;
  };
  const enlazar = (origen: string, puertoOrigen: string, destino: string, puertoDestino: string): void => {
    conexiones.push({
      origen: { nodo: origen, puerto: puertoOrigen },
      destino: { nodo: destino, puerto: puertoDestino },
    });
  };

  // --- cadena de voz (fila inferior, izquierda → derecha) ---
  // idVoz/puertoVoz recorren la cadena: cada nodo de enriquecimiento emite por «mezcla».
  const idFuente = crear('fuente-audio', { x: 0, y: 240 }, { archivo: entrada.activoVoz });
  let idVoz = idFuente;
  let puertoVoz = 'salida';

  if (modulos.limpieza) {
    const idLimpieza = crear(
      'limpieza-ruido',
      { x: 340, y: 240 },
      { intensidad: preset.limpieza.intensidad, filtro: preset.limpieza.filtro },
    );
    enlazar(idVoz, puertoVoz, idLimpieza, 'entrada');
    idVoz = idLimpieza;
    puertoVoz = 'salida';
  }
  const idVozBase = idVoz;
  const puertoVozBase = puertoVoz;

  // --- rama de datos (fila superior) ---
  let idTranscripcion: string | null = null;
  if (modulos.transcripcion) {
    if (entrada.idTranscripcionSubida) {
      // Transcripción ya disponible en la sesión: se omite Whisper (y su backend).
      idTranscripcion = crear(
        'transcripcion-archivo',
        { x: 680, y: 40 },
        { idDato: entrada.idTranscripcionSubida },
      );
    } else {
      idTranscripcion = crear(
        'transcripcion-whisper',
        { x: 680, y: 40 },
        { modelo: preset.transcripcion.modelo, idioma: preset.transcripcion.idioma },
      );
      enlazar(idVozBase, puertoVozBase, idTranscripcion, 'entrada');
    }
  }

  // --- cadena de enriquecimiento (vuelve a la fila inferior) ---
  if (modulos.sfx && idTranscripcion) {
    const idSfx = crear(
      'colocacion-sfx',
      { x: 680, y: 420 },
      { gananciaSfxDb: preset.sfx.gananciaSfxDb, desplazamientoMs: preset.sfx.desplazamientoMs },
    );
    enlazar(idVozBase, puertoVozBase, idSfx, 'voz');
    enlazar(idTranscripcion, 'transcripcion', idSfx, 'transcripcion');
    idVoz = idSfx;
    puertoVoz = 'mezcla';
  }

  if (modulos.muletillas && idTranscripcion) {
    const idMuletillas = crear(
      'eliminacion-muletillas',
      { x: 1020, y: 240 },
      {
        pausaMinimaMs: preset.muletillas.pausaMinimaMs,
        fundidoMs: preset.muletillas.fundidoMs,
        modo: preset.muletillas.modo,
      },
    );
    enlazar(idVoz, puertoVoz, idMuletillas, 'audio');
    enlazar(idTranscripcion, 'transcripcion', idMuletillas, 'transcripcion');
    idVoz = idMuletillas;
    puertoVoz = 'salida';
  }

  if (modulos.musica && idTranscripcion) {
    const idTension = crear('analisis-tension', { x: 1020, y: 40 }, { motor: 'heuristica' });
    enlazar(idTranscripcion, 'transcripcion', idTension, 'transcripcion');
    const idMusica = crear(
      'asignacion-musica',
      { x: 1360, y: 240 },
      {
        pista: entrada.idPistaMusical,
        variarPorTension: preset.musica.variarPorTension,
        gananciaMusicaDb: preset.musica.gananciaMusicaDb,
        ducking: preset.musica.ducking,
        gananciaDuckingDb: preset.musica.gananciaDuckingDb,
      },
    );
    enlazar(idVoz, puertoVoz, idMusica, 'voz');
    enlazar(idTension, 'curva', idMusica, 'curva');
    idVoz = idMusica;
    puertoVoz = 'mezcla';
  }

  let idFinal = idVoz;
  if (modulos.masterizado) {
    const idGanancia = crear(
      'ganancia',
      { x: 1700, y: 240 },
      {
        modo: 'normalizar_sonoridad',
        objetivoRmsDb: preset.masterizado.objetivoRmsDb,
        picoMaximoDbfs: preset.masterizado.picoMaximoDbfs,
      },
    );
    enlazar(idVoz, puertoVoz, idGanancia, 'entrada');
    idFinal = idGanancia;
  }

  const etapas = conEtapas(tipoPorId);
  return { nodos, conexiones, idNodoFinal: idFinal, idNodoTranscripcion: idTranscripcion, etapas };
}

/** Etiquetas legibles de los módulos (avisos y explicaciones). */
export const ETIQUETAS_MODULO: Record<ClaveModuloExpres, string> = {
  limpieza: 'Limpieza de ruido',
  transcripcion: 'Transcripción',
  muletillas: 'Quitar muletillas',
  sfx: 'Efectos de sonido',
  musica: 'Música de fondo',
  masterizado: 'Masterizado',
};

/**
 * Módulos que hay que apagar (en cascada) cuando se desactiva uno: apagar la
 * transcripción arrastra a sus dependientes; los demás no tienen cascada.
 */
export function cascadaAlDesactivar(clave: ClaveModuloExpres): ClaveModuloExpres[] {
  if (clave === 'transcripcion') {
    return [...MODULOS_QUE_REQUIEREN_TRANSCRIPCION];
  }
  return [];
}

/** Texto de la transcripción como guion legible con marcas de tiempo. */
export function transcripcionATexto(
  transcripcion: { segmentos: { inicioMs: number; finMs: number; texto: string }[] },
  nombre: string,
): string {
  const minutos = (ms: number) => {
    const s = Math.floor(ms / 1000);
    return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  const cuerpo = transcripcion.segmentos.map((s) => `[${minutos(s.inicioMs)} → ${minutos(s.finMs)}] ${s.texto}`).join('\n');
  return `Transcripción de «${nombre}» — Telar Audio\n\n${cuerpo}\n`;
}

/**
 * Lógica PURA de un interruptor de módulo (extraída para probarla sin el
 * almacén). Reglas:
 * - Apagar la transcripción arrastra a sus dependientes (sus nodos la exigen)
 *   y se explica en las notas.
 * - Encender un DEPENDIENTE con la transcripción apagada la activa también
 *   (y se explica): solo aplica a los módulos que de verdad la necesitan.
 * - Encender «limpieza» o «masterizado» (independientes) nunca toca la
 *   transcripción.
 */
export function aplicarAlternancia(
  modulos: ModulosExpres,
  clave: ClaveModuloExpres,
): { modulos: ModulosExpres; notas: string[] } {
  const nuevos: ModulosExpres = { ...modulos, [clave]: !modulos[clave] };
  const notas: string[] = [];
  const requiereTranscripcion = MODULOS_QUE_REQUIEREN_TRANSCRIPCION.includes(clave);

  if (clave === 'transcripcion' && !nuevos.transcripcion) {
    const arrastrados = MODULOS_QUE_REQUIEREN_TRANSCRIPCION.filter((dependiente) => nuevos[dependiente]);
    for (const dependiente of arrastrados) {
      nuevos[dependiente] = false;
    }
    if (arrastrados.length > 0) {
      notas.push(
        `al apagar la transcripción se apagaron también: ${arrastrados.map((c) => `«${ETIQUETAS_MODULO[c]}»`).join(', ')}`,
      );
    }
    return { modulos: nuevos, notas };
  }

  if (requiereTranscripcion && nuevos[clave] && !nuevos.transcripcion) {
    nuevos.transcripcion = true;
    notas.push(`«${ETIQUETAS_MODULO[clave]}» necesita la transcripción: se activó también`);
  }
  return { modulos: nuevos, notas };
}

/**
 * Traduce un instante del audio BASE (el que describe la transcripción) al
 * instante equivalente del audio RESULTADO, donde el nodo de muletillas ya
 * cerró los huecos: sin esto, pulsar una línea del guion aterrizaría tarde
 * por todo lo eliminado antes de ese punto. Determinista: recalcula el mismo
 * plan que ejecutó el nodo (respeta la revisión del dato).
 */
export function traducirTiempoGuion(
  msBase: number,
  transcripcion: TranscripcionV1,
  catalogo: string[],
  parametros: { pausaMinimaMs: number; fundidoMs: number; modo: 'solo_pausas' | 'siempre' },
): number {
  const plan = planSinMuletillas(transcripcion, catalogo, parametros);
  if (plan.msEliminados === 0) {
    return msBase;
  }
  for (const tramo of plan.tramos) {
    if (msBase < tramo.offsetMs) {
      // Cayó dentro de un corte: al borde del audio conservado más cercano.
      return tramo.inicioResultadoMs;
    }
    if (msBase < tramo.offsetMs + tramo.duracionMs) {
      return tramo.inicioResultadoMs + (msBase - tramo.offsetMs);
    }
  }
  return plan.duracionResultadoMs;
}
