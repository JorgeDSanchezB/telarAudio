/**
 * Pruebas del mezclador por trozos (servicios/troceo.ts): la voz se lee por
 * rangos del backend y se mezcla con efectos y música por posiciones
 * absolutas; renderizar por trozos debe dar EXACTAMENTE lo mismo que
 * renderizar de una sola vez, también cuando un elemento cruza el borde.
 */

import { describe, expect, it } from 'vitest';
import type { Estudio } from './estudio';
import { renderizarTrozo } from './troceo';
import type { ContextoRender } from './troceo';
import { empaquetarWavPcm16, parsearCabeceraWav } from './trozos';

const TASA = 48_000;

function wavDeRampa(muestras: number): { wav: Uint8Array; flotantes: Float32Array } {
  const pcm = new Uint8Array(muestras * 2);
  const vista = new DataView(pcm.buffer);
  const flotantes = new Float32Array(muestras);
  for (let i = 0; i < muestras; i += 1) {
    const valor = ((i % 4800) / 4800) * 0.4;
    flotantes[i] = Math.round(valor * 32767) / 32768;
    vista.setInt16(i * 2, Math.round(valor * 32767), true);
  }
  return { wav: empaquetarWavPcm16(pcm, TASA, 1), flotantes };
}

function contextoBase(wav: Uint8Array): ContextoRender {
  const estudioFalso = {
    clienteBackend: {
      leerResultadoRango: async (_capacidad: string, _id: string, desde: number, hasta: number) => ({
        bytes: wav.slice(desde, Math.min(hasta + 1, wav.length)),
        total: wav.length,
      }),
    },
  } as unknown as Estudio;
  const cabecera = parsearCabeceraWav(wav);
  return {
    estudio: estudioFalso,
    fuente: { capacidad: 'transcodificar', idTrabajo: 'trabajo-prueba', cabecera },
    plan: {
      tramos: [
        { offsetMs: 0, duracionMs: 1000, inicioResultadoMs: 0, fundidoEntradaMs: 0, fundidoSalidaMs: 0 },
        { offsetMs: 1500, duracionMs: 1000, inicioResultadoMs: 1000, fundidoEntradaMs: 0, fundidoSalidaMs: 0 },
      ],
      duracionResultadoMs: 2000,
      msEliminados: 500,
      detecciones: [],
    },
    tasa: TASA,
    maxBytesLectura: 1024 * 1024,
    sfx: [],
    musica: null,
  };
}

async function renderizarEnTrozos(
  ctx: ContextoRender,
  totalMuestras: number,
  tamanoTrozo: number,
): Promise<Float32Array> {
  const partes: Float32Array[] = [];
  for (let inicio = 0; inicio < totalMuestras; inicio += tamanoTrozo) {
    partes.push(await renderizarTrozo(ctx, inicio, Math.min(totalMuestras, inicio + tamanoTrozo)));
  }
  const salida = new Float32Array(totalMuestras);
  let cursor = 0;
  for (const parte of partes) {
    salida.set(parte, cursor);
    cursor += parte.length;
  }
  return salida;
}

describe('renderizarTrozo', () => {
  it('lee la voz por rangos y respeta los tramos conservados (corta el hueco)', async () => {
    const { wav, flotantes } = wavDeRampa(TASA * 3);
    const ctx = contextoBase(wav);
    const salida = await renderizarTrozo(ctx, 0, TASA * 2);
    expect(salida.length).toBe(TASA * 2);
    // Primer tramo: voz base [0, 1000 ms] en resultado [0, 1000 ms].
    expect(salida[100]).toBeCloseTo(flotantes[100]!, 5);
    expect(salida[TASA - 1]).toBeCloseTo(flotantes[TASA - 1]!, 5);
    // Segundo tramo: base [1500, 2500 ms] en resultado [1000, 2000 ms].
    expect(salida[TASA + 100]).toBeCloseTo(flotantes[Math.round(1.5 * TASA) + 100]!, 5);
    expect(salida[TASA * 2 - 1]).toBeCloseTo(flotantes[Math.round(2.5 * TASA) - 1]!, 5);
  });

  it('renderizar por trozos coincide exactamente con renderizar de una vez', async () => {
    const { wav } = wavDeRampa(TASA * 3);
    const ctx = contextoBase(wav);
    const deUnaVez = await renderizarTrozo(ctx, 0, TASA * 2);
    const porTrozos = await renderizarEnTrozos(ctx, TASA * 2, 29_999);
    expect(Array.from(porTrozos)).toEqual(Array.from(deUnaVez));
  });

  it('un efecto que cruza el borde del trozo suena igual en ambos trozos', async () => {
    const { wav, flotantes } = wavDeRampa(TASA * 3);
    const ctx = contextoBase(wav);
    // SFX de 100 ms que empieza en 950 ms (cruza el corte en 1000 ms = 48000 muestras).
    const muestrasSfx = new Float32Array(4800).fill(0.25);
    ctx.sfx = [
      {
        muestras: muestrasSfx,
        inicioMuestra: 45_600,
        duracionMuestras: 4800,
        offsetMuestra: 0,
        gananciaLineal: 1,
        fundidoEntradaMuestras: 0,
        fundidoSalidaMuestras: 0,
      },
    ];
    const deUnaVez = await renderizarTrozo(ctx, 0, TASA * 2);
    const porTrozos = await renderizarEnTrozos(ctx, TASA * 2, 30_000);
    expect(Array.from(porTrozos)).toEqual(Array.from(deUnaVez));
    // Antes del borde: voz + sfx; después del borde: voz (tramo 2) + sfx.
    expect(deUnaVez[46_000]).toBeCloseTo(flotantes[46_000]! + 0.25, 4);
    expect(deUnaVez[48_500]).toBeCloseTo(flotantes[Math.round(1.5 * TASA) + 500]! + 0.25, 4);
    // Fuera de la ventana del efecto no hay contribución.
    expect(deUnaVez[45_599]).toBeCloseTo(flotantes[45_599]!, 5);
    expect(deUnaVez[50_400]).toBeCloseTo(flotantes[Math.round(1.5 * TASA) + 2400]!, 5);
  });

  it('la música con loop y ganancia se mezcla por trozos sin costuras', async () => {
    const { wav, flotantes } = wavDeRampa(TASA * 3);
    const ctx = contextoBase(wav);
    const pista = new Float32Array(TASA * 2).fill(0.1);
    ctx.musica = {
      pistas: { pista: pista },
      tramos: [
        {
          pistaId: 'pista',
          inicioMuestra: 0,
          duracionMuestras: TASA * 2,
          offsetMuestra: 0,
          gananciaLineal: 0.5,
          fundidoEntradaMuestras: 0,
          fundidoSalidaMuestras: 0,
        },
      ],
    };
    const deUnaVez = await renderizarTrozo(ctx, 0, TASA * 2);
    const porTrozos = await renderizarEnTrozos(ctx, TASA * 2, 37_777);
    expect(Array.from(porTrozos)).toEqual(Array.from(deUnaVez));
    expect(deUnaVez[100]).toBeCloseTo(flotantes[100]! + 0.05, 4);
    expect(deUnaVez[TASA + 100]).toBeCloseTo(flotantes[Math.round(1.5 * TASA) + 100]! + 0.05, 4);
  });

  it('cambia de pista entre tramos de música (varias pistas por id)', async () => {
    const { wav, flotantes } = wavDeRampa(TASA * 3);
    const ctx = contextoBase(wav);
    const calma = new Float32Array(TASA).fill(0.1);
    const batalla = new Float32Array(TASA).fill(0.2);
    ctx.musica = {
      pistas: { calma, batalla },
      tramos: [
        {
          pistaId: 'calma',
          inicioMuestra: 0,
          duracionMuestras: TASA,
          offsetMuestra: 0,
          gananciaLineal: 0.5,
          fundidoEntradaMuestras: 0,
          fundidoSalidaMuestras: 0,
        },
        {
          pistaId: 'batalla',
          inicioMuestra: TASA,
          duracionMuestras: TASA,
          offsetMuestra: 0,
          gananciaLineal: 0.5,
          fundidoEntradaMuestras: 0,
          fundidoSalidaMuestras: 0,
        },
      ],
    };
    const deUnaVez = await renderizarTrozo(ctx, 0, TASA * 2);
    const porTrozos = await renderizarEnTrozos(ctx, TASA * 2, 31_111);
    expect(Array.from(porTrozos)).toEqual(Array.from(deUnaVez));
    // Primer tramo con la pista calma (0.1 × 0.5 = 0.05).
    expect(deUnaVez[100]).toBeCloseTo(flotantes[100]! + 0.05, 4);
    // Segundo tramo con la pista batalla (0.2 × 0.5 = 0.1).
    expect(deUnaVez[TASA + 100]).toBeCloseTo(flotantes[Math.round(1.5 * TASA) + 100]! + 0.1, 4);
  });

  it('aplica fundidos de entrada y salida en los tramos con corte', async () => {
    const { wav, flotantes } = wavDeRampa(TASA * 3);
    const ctx = contextoBase(wav);
    ctx.plan = {
      tramos: [
        { offsetMs: 0, duracionMs: 1000, inicioResultadoMs: 0, fundidoEntradaMs: 0, fundidoSalidaMs: 50 },
        { offsetMs: 1500, duracionMs: 1000, inicioResultadoMs: 1000, fundidoEntradaMs: 50, fundidoSalidaMs: 0 },
      ],
      duracionResultadoMs: 2000,
      msEliminados: 500,
      detecciones: [],
    };
    const salida = await renderizarTrozo(ctx, 0, TASA * 2);
    // Al final del primer tramo la ganancia cae hacia ~0; al inicio del segundo también.
    const finTramo1 = Math.abs(salida[TASA - 1]!) / Math.abs(flotantes[TASA - 1]!);
    expect(finTramo1).toBeLessThan(0.05);
    const inicioTramo2 = Math.abs(salida[TASA + 100]!) / Math.abs(flotantes[Math.round(1.5 * TASA) + 100]!);
    expect(inicioTramo2).toBeLessThan(0.05);
    // En el centro del segundo tramo no hay atenuación.
    expect(salida[TASA + TASA / 2]).toBeCloseTo(flotantes[Math.round(1.5 * TASA) + TASA / 2]!, 5);
  });
});
