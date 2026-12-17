/**
 * Lógica pura de colocación de efectos de sonido por palabras clave
 * (migración de la Fase 2.5 de bardoStudio): el diccionario vive en la
 * configuración (catálogo auditable), cada coincidencia coloca el efecto en
 * el segundo exacto del fin de la palabra.
 *
 * Regla de disparo — UNA palabra basta (no hace falta ninguna frase):
 *  - Cada palabra de la transcripción se normaliza (minúsculas, sin
 *    puntuación, sin tildes) y se compara con los términos del catálogo, con
 *    tolerancia de plural (término + "s" / "es"). Así «magico», «mágico» y
 *    «mágicos» disparan el mismo efecto.
 *  - Si una palabra coincide con VARIOS efectos del catálogo (p. ej. «trueno»
 *    con «Trueno cercano» y «Trueno lejano»), suena UNO solo: se elige de
 *    forma determinista y rota entre las apariciones (1.ª cercano, 2.ª lejano,
 *    3.ª cercano…), nunca los dos a la vez.
 *  - Un efecto (o cualquiera de sus variantes en conflicto) no vuelve a
 *    dispararse hasta pasado `separacionMinimaMs` desde su último disparo:
 *    evita dobles golpes como «destello mágico» (dos palabras del mismo grupo
 *    en la misma frase) y reinicios de ambientes largos (override por efecto).
 */

import { aplanarPalabras, normalizarPalabra } from './transcripcion';
import type { TranscripcionV1 } from './transcripcion';

/** Un efecto del catálogo: archivo servido por la app + términos disparadores. */
export interface EfectoCatalogo {
  id: string;
  nombre: string;
  /** Ruta pública del WAV (p. ej. "/sfx/campana.wav") o id de activo ("activo:<id>"). */
  ruta: string;
  /** Términos (palabras sueltas, con sinónimos/plurales) que lo disparan. */
  terminos: string[];
  /** Ganancia propia del efecto (dB), opcional. */
  gananciaDb?: number;
  /** Tope opcional de reproducción (ms) para efectos ambientales largos. */
  duracionMaximaMs?: number;
  /**
   * Tiempo mínimo (ms) antes de volver a disparar este efecto (solo puede
   * ALARGAR el valor global `audio.sfx.separacionMinimaMs`). Útil en efectos
   * ambientales largos que no deben reiniciarse mientras suenan.
   */
  separacionMinimaMs?: number;
}

export interface ParametrosSfx {
  gananciaSfxDb: number;
  /** Desplazamiento respecto al fin de la palabra (negativo = antes). */
  desplazamientoMs: number;
  /**
   * Tiempo mínimo (ms) entre disparos de un mismo efecto/grupo de variantes.
   * Vive en la configuración (`audio.sfx.separacionMinimaMs`), nunca inline.
   */
  separacionMinimaMs: number;
}

export interface ColocacionSfx {
  /** Índice de la palabra disparadora (en el aplanado). */
  indicePalabra: number;
  palabra: string;
  /** Efecto del catálogo que suena. */
  efecto: EfectoCatalogo;
  /** ms exacto de la mezcla donde entra el efecto. */
  enMs: number;
  /** false si la revisión del dato la desactivó (índice estable). */
  activa: boolean;
}

export interface PlanSfx {
  /** TODAS las colocaciones aceptadas (activas y desactivadas), en orden estable. */
  colocaciones: ColocacionSfx[];
  /** Solo las activas (las que entran en la mezcla). */
  activas: ColocacionSfx[];
  /** Efectos del catálogo referenciados sin ruta utilizable (aviso). */
  efectosSinArchivo: EfectoCatalogo[];
}

const DIACRITICOS = /[\u0300-\u036f]/g;

/**
 * Normaliza un término o palabra para comparar: minúsculas, sin puntuación y
 * sin tildes («mágico» y «magico» son la misma palabra; «gruñido» y «grunido»
 * también).
 */
export function normalizarPalabraSfx(palabra: string): string {
  return normalizarPalabra(palabra).normalize('NFD').replace(DIACRITICOS, '');
}

/** Variantes de un término que disparan el mismo efecto (singular + plurales). */
function variantesDeTermino(termino: string): string[] {
  const base = normalizarPalabraSfx(termino);
  if (!base) return [];
  return [base, `${base}s`, `${base}es`];
}

/**
 * Índice término normalizado → efectos candidatos (en orden de catálogo, sin
 * duplicados). Varios efectos pueden compartir una palabra: es la base de la
 * resolución «uno solo de ellos suena».
 */
function indiceDeCandidatos(catalogo: EfectoCatalogo[]): Map<string, EfectoCatalogo[]> {
  const indice = new Map<string, EfectoCatalogo[]>();
  for (const efecto of catalogo) {
    const vistos = new Set<string>();
    for (const termino of efecto.terminos) {
      for (const variante of variantesDeTermino(termino)) {
        if (vistos.has(variante)) continue;
        vistos.add(variante);
        const lista = indice.get(variante);
        if (!lista) {
          indice.set(variante, [efecto]);
        } else if (!lista.some((candidato) => candidato.id === efecto.id)) {
          lista.push(efecto);
        }
      }
    }
  }
  return indice;
}

/**
 * Aplica el diccionario sobre las palabras de la transcripción. Coincidencia
 * por palabra suelta: igualdad del término normalizado (sin tildes) con
 * tolerancia de plural (término + "s" / "es"). Si varias entradas comparten
 * la palabra se elige UNA (rotación determinista entre apariciones); un grupo
 * no se repite dentro de `separacionMinimaMs`. Las colocaciones desactivadas
 * en la revisión del dato (revision.desactivarSfx, por índice de colocación)
 * se listan pero no suenan.
 */
export function planSfx(
  transcripcion: TranscripcionV1,
  catalogo: EfectoCatalogo[],
  parametros: ParametrosSfx,
): PlanSfx {
  const indice = indiceDeCandidatos(catalogo);
  const desactivadas = new Set(transcripcion.revision?.desactivarSfx ?? []);
  const palabras = aplanarPalabras(transcripcion);
  const colocaciones: ColocacionSfx[] = [];
  /** Disparos aceptados por grupo de candidatos (para rotar entre variantes). */
  const disparosPorGrupo = new Map<string, number>();
  /** Último instante (ms) en que sonó cada efecto, para la separación mínima. */
  const ultimoDisparoMs = new Map<string, number>();

  palabras.forEach((palabra, indicePalabra) => {
    const normalizada = normalizarPalabraSfx(palabra.palabra);
    if (!normalizada) return;
    const candidatos = indice.get(normalizada);
    if (!candidatos || candidatos.length === 0) return;

    const claveGrupo = candidatos.map((efecto) => efecto.id).sort().join('|');
    const disparos = disparosPorGrupo.get(claveGrupo) ?? 0;
    const efecto = candidatos[disparos % candidatos.length]!;
    const enMs = Math.max(0, palabra.finMs + parametros.desplazamientoMs);

    // Separación mínima: el global manda; un efecto puede alargarla.
    const separacion = Math.max(
      parametros.separacionMinimaMs,
      ...candidatos.map((candidato) => candidato.separacionMinimaMs ?? 0),
    );
    const demasiadoPronto = candidatos.some((candidato) => {
      const ultimo = ultimoDisparoMs.get(candidato.id);
      return ultimo !== undefined && enMs - ultimo < separacion;
    });
    if (demasiadoPronto) return;

    // El disparo ocupa a TODO el grupo: una variante hermana no puede sonar
    // encima (p. ej. «rugido» de bestia y «dragón» en la misma frase).
    for (const candidato of candidatos) ultimoDisparoMs.set(candidato.id, enMs);
    disparosPorGrupo.set(claveGrupo, disparos + 1);

    colocaciones.push({
      indicePalabra,
      palabra: palabra.palabra,
      efecto,
      enMs,
      activa: !desactivadas.has(indicePalabra),
    });
  });

  const activas = colocaciones.filter((c) => c.activa);
  const referenciados = new Set(activas.map((c) => c.efecto.id));
  const efectosSinArchivo = catalogo.filter(
    (efecto) => referenciados.has(efecto.id) && !efecto.ruta.startsWith('activo:'),
  );
  return { colocaciones, activas, efectosSinArchivo };
}
