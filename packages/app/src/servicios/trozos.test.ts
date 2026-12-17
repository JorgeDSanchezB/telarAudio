/**
 * Pruebas de las utilidades puras del tejido por trozos (servicios/trozos.ts):
 * cabeceras WAV, PCM, medición de RMS incremental, planes de corte y mezcla.
 */

import { describe, expect, it } from 'vitest';
import { planSinMuletillas } from '@telar/nodos';
import type { TranscripcionV1 } from '@telar/nodos';
import {
  GANANCIA_MINIMA_FUNDIDO,
  MedidorRmsPcm16,
  ajustarPlanADuracion,
  cabeceraWavPcm16,
  empaquetarWavPcm16,
  float32MonoAPcm16,
  gananciaConFundidos,
  mapearBaseAResultado,
  mezclarMono,
  parsearCabeceraWav,
  pcm16AFloat32Mono,
  planIdentidad,
  planificarTrozos,
  remuestrearLineal,
  rmsPorVentanas,
  traducirMsBaseAResultado,
} from './trozos';

function pcm16DeValores(valores: number[]): Uint8Array {
  const salida = new Uint8Array(valores.length * 2);
  const vista = new DataView(salida.buffer);
  valores.forEach((valor, i) => vista.setInt16(i * 2, valor, true));
  return salida;
}

describe('cabeceras y PCM WAV', () => {
  it('empaquetar y parsear cabecera es ida y vuelta', () => {
    const pcm = new Uint8Array(800 * 2); // 800 tramas = 100 ms a 8 kHz
    const wav = empaquetarWavPcm16(pcm, 8000, 1);
    expect(wav.length).toBe(44 + 1600);
    const cabecera = parsearCabeceraWav(wav);
    expect(cabecera).toMatchObject({
      tasaMuestreo: 8000,
      canales: 1,
      bitsPorMuestra: 16,
      desplazamientoDatos: 44,
      bytesDatos: 1600,
      duracionMs: 100,
    });
  });

  it('parsea WAV estéreo y calcula duración con bytesDatos = 0 usando el tamaño total', () => {
    const wav = empaquetarWavPcm16(new Uint8Array(4 * 2 * 2), 4000, 2);
    // Fuerza data size = 0 (WAV de streaming): debe usar el resto del archivo.
    new DataView(wav.buffer).setUint32(40, 0, true);
    const cabecera = parsearCabeceraWav(wav);
    expect(cabecera.canales).toBe(2);
    expect(cabecera.bytesDatos).toBe(16);
    expect(cabecera.duracionMs).toBe(1);
  });

  it('rechaza bytes que no son WAV RIFF', () => {
    expect(() => parsearCabeceraWav(new Uint8Array(64))).toThrow(/RIFF/);
  });

  it('cabeceraWavPcm16 declara el tamaño exacto del PCM', () => {
    const cabecera = cabeceraWavPcm16(48000, 1, 96000);
    const vista = new DataView(cabecera.buffer);
    expect(vista.getUint32(4, true)).toBe(36 + 96000);
    expect(vista.getUint32(40, true)).toBe(96000);
    expect(vista.getUint16(22, true)).toBe(1);
    expect(vista.getUint32(24, true)).toBe(48000);
  });

  it('pcm16AFloat32Mono promedia canales y float32MonoAPcm16 redondea', () => {
    const pcm = pcm16DeValores([16384, -16384, 32767, 32767, -32768, -32768]);
    const mono = pcm16AFloat32Mono(pcm, 2, 0, 3);
    expect(mono[0]).toBeCloseTo(0, 5);
    expect(mono[1]).toBeCloseTo(1, 3);
    expect(mono[2]).toBeCloseTo(-1, 3);
    const deVuelta = float32MonoAPcm16(new Float32Array([0, 0.5, -0.5]));
    const vista = new DataView(deVuelta.buffer);
    expect(vista.getInt16(0, true)).toBe(0);
    expect(vista.getInt16(2, true)).toBeCloseTo(16384, -1);
    expect(vista.getInt16(4, true)).toBeCloseTo(-16384, -1);
  });
});

describe('medición de RMS incremental', () => {
  it('constante 0.5 da -6.02 dBFS y es igual alimentando PCM o Float32', () => {
    const medidorPcm = new MedidorRmsPcm16(8000, 1);
    const pcm = pcm16DeValores(new Array(8000).fill(16384));
    medidorPcm.añadir(pcm.subarray(0, 4000));
    medidorPcm.añadir(pcm.subarray(4000));
    const medidorFloat = new MedidorRmsPcm16(8000, 1);
    const muestras = new Float32Array(8000).fill(0.5);
    medidorFloat.añadirMuestras(muestras.subarray(0, 3000));
    medidorFloat.añadirMuestras(muestras.subarray(3000));
    expect(medidorPcm.resultadoDb()).toBeCloseTo(-6.02, 1);
    expect(medidorFloat.resultadoDb()).toBeCloseTo(-6.02, 1);
  });

  it('silencio absoluto da -Infinity', () => {
    const medidor = new MedidorRmsPcm16(8000, 1);
    medidor.añadir(new Uint8Array(8000 * 2));
    expect(medidor.resultadoDb()).toBe(-Infinity);
  });

  it('la compuerta descarta tramas de silencio de 100 ms', () => {
    const medidor = new MedidorRmsPcm16(8000, 1);
    const silencio = new Float32Array(800);
    const voz = new Float32Array(800).fill(0.5);
    medidor.añadirMuestras(silencio);
    medidor.añadirMuestras(voz);
    expect(medidor.resultadoDb()).toBeCloseTo(-6.02, 1);
  });

  it('rmsPorVentanas mide la energía por ventana de 100 ms', () => {
    const muestras = new Float32Array(8000);
    muestras.fill(0.5, 0, 4000);
    const rms = rmsPorVentanas(muestras, 8000, 100);
    expect(rms.length).toBe(10);
    expect(rms[0]).toBeCloseTo(0.5, 3);
    expect(rms[5]).toBe(0);
  });
});

describe('planes de trozos y mapeo de tiempos', () => {
  it('planificarTrozos parte en intervalos consecutivos que cubren todo', () => {
    expect(planificarTrozos(1250, 500)).toEqual([
      { inicioMs: 0, finMs: 500 },
      { inicioMs: 500, finMs: 1000 },
      { inicioMs: 1000, finMs: 1250 },
    ]);
    expect(planificarTrozos(1000, 500)).toEqual([
      { inicioMs: 0, finMs: 500 },
      { inicioMs: 500, finMs: 1000 },
    ]);
    expect(planificarTrozos(0, 500)).toEqual([{ inicioMs: 0, finMs: 1 }]);
  });

  it('mapearBaseAResultado traduce tramos conservados y descarta cortes', () => {
    const transcripcion: TranscripcionV1 = {
      tipoDato: 'transcripcion/v1',
      idioma: 'es',
      modelo: 'tiny',
      duracionMs: 4000,
      segmentos: [
        {
          inicioMs: 0,
          finMs: 4000,
          texto: 'hola eh adiós',
          palabras: [
            { palabra: 'hola', inicioMs: 0, finMs: 900 },
            { palabra: 'eh', inicioMs: 1000, finMs: 1500 },
            { palabra: 'adiós', inicioMs: 2000, finMs: 3000 },
          ],
        },
      ],
    };
    const plan = planSinMuletillas(transcripcion, ['eh'], {
      pausaMinimaMs: 0,
      fundidoMs: 20,
      modo: 'siempre',
    });
    expect(plan.duracionResultadoMs).toBe(3500);
    expect(mapearBaseAResultado(500, plan)).toBe(500);
    expect(mapearBaseAResultado(1200, plan)).toBeNull();
    expect(mapearBaseAResultado(2500, plan)).toBe(2000);
    expect(traducirMsBaseAResultado(1200, plan)).toBe(1000);
    expect(traducirMsBaseAResultado(9999, plan)).toBe(3500);
  });

  it('ajustarPlanADuracion recorta y extiende el plan hasta la duración real', () => {
    const identidad = planIdentidad(1000);
    expect(ajustarPlanADuracion(identidad, 1500).duracionResultadoMs).toBe(1500);
    const extendido = ajustarPlanADuracion(identidad, 1500);
    expect(extendido.tramos).toHaveLength(2);
    expect(extendido.tramos[1]).toMatchObject({ offsetMs: 1000, duracionMs: 500, inicioResultadoMs: 1000 });

    const recortado = ajustarPlanADuracion(identidad, 600);
    expect(recortado.duracionResultadoMs).toBe(600);
    expect(recortado.tramos[0]!.duracionMs).toBe(600);

    // Plan con un corte en [1000, 1500]: al recortar a 3000 debe terminar en 2500.
    const transcripcion: TranscripcionV1 = {
      tipoDato: 'transcripcion/v1',
      idioma: 'es',
      modelo: 'tiny',
      duracionMs: 4000,
      segmentos: [
        {
          inicioMs: 0,
          finMs: 4000,
          texto: 'hola eh adiós',
          palabras: [
            { palabra: 'hola', inicioMs: 0, finMs: 900 },
            { palabra: 'eh', inicioMs: 1000, finMs: 1500 },
            { palabra: 'adiós', inicioMs: 2000, finMs: 3000 },
          ],
        },
      ],
    };
    const plan = planSinMuletillas(transcripcion, ['eh'], { pausaMinimaMs: 0, fundidoMs: 20, modo: 'siempre' });
    const ajustado = ajustarPlanADuracion(plan, 3000);
    expect(ajustado.duracionResultadoMs).toBe(2500);
    expect(ajustado.tramos).toHaveLength(2);
    expect(ajustado.tramos[1]).toMatchObject({ offsetMs: 1500, duracionMs: 1500, inicioResultadoMs: 1000 });
  });
});

describe('fundidos y mezcla', () => {
  it('gananciaConFundidos aplica rampas lineales de entrada y salida', () => {
    expect(gananciaConFundidos(50, 100, 1, 0, 0)).toBe(1);
    expect(gananciaConFundidos(0, 100, 1, 10, 0)).toBeCloseTo(GANANCIA_MINIMA_FUNDIDO, 6);
    expect(gananciaConFundidos(5, 100, 1, 10, 0)).toBeCloseTo(0.50005, 4);
    expect(gananciaConFundidos(10, 100, 1, 10, 0)).toBe(1);
    expect(gananciaConFundidos(99, 100, 1, 0, 10)).toBeLessThan(0.2);
    expect(gananciaConFundidos(90, 100, 1, 0, 10)).toBe(1);
  });

  it('mezclarMono suma con ganancia, offset y fundidos', () => {
    const destino = new Float32Array(6);
    const elemento = new Float32Array([1, 1, 1, 1]);
    mezclarMono(destino, [
      {
        muestras: elemento,
        inicioMuestra: 1,
        duracionMuestras: 4,
        offsetMuestra: 0,
        gananciaLineal: 0.5,
        fundidoEntradaMuestras: 0,
        fundidoSalidaMuestras: 0,
      },
    ]);
    expect(Array.from(destino)).toEqual([0, 0.5, 0.5, 0.5, 0.5, 0]);
  });

  it('remuestrearLineal conserva constantes y ajusta la longitud', () => {
    const constantes = new Float32Array(100).fill(0.25);
    const salida = remuestrearLineal(constantes, 147);
    expect(salida.length).toBe(147);
    expect(salida[0]).toBeCloseTo(0.25, 6);
    expect(salida[146]).toBeCloseTo(0.25, 6);
    const identidad = remuestrearLineal(constantes, 100);
    expect(identidad.length).toBe(100);
    expect(remuestrearLineal(new Float32Array(0), 10).every((v) => v === 0)).toBe(true);
  });
});
