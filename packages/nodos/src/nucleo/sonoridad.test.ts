/**
 * Pruebas de sonoridad y masterizado (nucleo/sonoridad.ts): medición RMS con
 * compuerta, ganancia a objetivo y limitador con lookahead procesable por
 * bloques (el estado persiste entre trozos sin costuras).
 */

import { describe, expect, it } from 'vitest';
import {
  LimitadorPico,
  gananciaParaObjetivo,
  limitarCanales,
  masterizarCanales,
  medirPicoDb,
  medirRmsDb,
} from './sonoridad';

function dbALineal(db: number): number {
  return Math.pow(10, db / 20);
}

function señalDePrueba(longitud: number, tasa = 8000): Float32Array {
  const salida = new Float32Array(longitud);
  let semilla = 12345;
  for (let i = 0; i < longitud; i += 1) {
    semilla = (semilla * 1103515245 + 12345) & 0x7fffffff;
    const ruido = (semilla / 0x7fffffff) * 2 - 1;
    salida[i] = 0.08 * Math.sin((2 * Math.PI * 220 * i) / tasa) + 0.02 * ruido;
  }
  // Picos aislados muy por encima del techo.
  salida[100] = 0.95;
  salida[101] = -0.9;
  salida[4000] = 0.8;
  return salida;
}

describe('medirRmsDb', () => {
  it('mide una constante de 0.5 como -6.02 dBFS', () => {
    const señal = new Float32Array(8000).fill(0.5);
    expect(medirRmsDb([señal], 8000)).toBeCloseTo(-6.02, 1);
  });

  it('devuelve -Infinity con silencio y con canales vacíos', () => {
    expect(medirRmsDb([new Float32Array(8000)], 8000)).toBe(-Infinity);
    expect(medirRmsDb([], 8000)).toBe(-Infinity);
  });

  it('la compuerta ignora tramas de silencio de 100 ms', () => {
    const señal = new Float32Array(16000);
    señal.fill(0.5, 8000);
    expect(medirRmsDb([señal], 8000)).toBeCloseTo(-6.02, 1);
  });
});

describe('gananciaParaObjetivo', () => {
  it('calcula la diferencia hacia el objetivo y respeta el límite', () => {
    expect(gananciaParaObjetivo(-30, -18)).toBe(12);
    expect(gananciaParaObjetivo(-10, -18)).toBe(-8);
    expect(gananciaParaObjetivo(-100, -18)).toBe(48);
    expect(gananciaParaObjetivo(0, -18)).toBe(-18);
    expect(gananciaParaObjetivo(-Infinity, -18)).toBe(0);
  });
});

describe('LimitadorPico', () => {
  it('no supera el techo y conserva la longitud total', () => {
    const tasa = 8000;
    const señal = señalDePrueba(16000, tasa);
    const limitados = limitarCanales([señal], tasa, -1);
    expect(limitados[0]!.length).toBe(señal.length);
    const pico = medirPicoDb(limitados);
    expect(pico).toBeLessThanOrEqual(-1 + 0.05);
    // Sin picos, la señal se conserva casi intacta (no comprime de más).
    const suave = new Float32Array(4000).fill(0.1);
    const resultadoSuave = limitarCanales([suave], tasa, -1);
    expect(resultadoSuave[0]![2000]).toBeCloseTo(0.1, 5);
  });

  it('procesar por bloques da exactamente lo mismo que de una sola vez', () => {
    const tasa = 8000;
    const señal = señalDePrueba(12000, tasa);
    const deUnaVez = limitarCanales([señal], tasa, -3);
    const limitador = new LimitadorPico(tasa, -3, 1);
    const partes: Float32Array[] = [];
    for (let inicio = 0; inicio < señal.length; inicio += 777) {
      const bloque = señal.subarray(inicio, Math.min(señal.length, inicio + 777));
      const emitidos = limitador.procesar([bloque]);
      partes.push(emitidos[0] ?? new Float32Array(0));
    }
    const cola = limitador.finalizar();
    partes.push(cola[0] ?? new Float32Array(0));
    const total = partes.reduce((suma, parte) => suma + parte.length, 0);
    expect(total).toBe(señal.length);
    const concatenado = new Float32Array(total);
    let cursor = 0;
    for (const parte of partes) {
      concatenado.set(parte, cursor);
      cursor += parte.length;
    }
    expect(Array.from(concatenado)).toEqual(Array.from(deUnaVez[0]!));
  });

  it('procesar bloques vacíos no altera la salida', () => {
    const tasa = 8000;
    const señal = señalDePrueba(2000, tasa);
    const referencia = limitarCanales([señal], tasa, -2);
    const limitador = new LimitadorPico(tasa, -2, 1);
    const partes: Float32Array[] = [];
    for (let inicio = 0; inicio < señal.length; inicio += 500) {
      const vacio = limitador.procesar([new Float32Array(0)]);
      expect(vacio[0]!.length).toBe(0);
      const emitidos = limitador.procesar([señal.subarray(inicio, Math.min(señal.length, inicio + 500))]);
      partes.push(emitidos[0] ?? new Float32Array(0));
    }
    partes.push(limitador.finalizar()[0] ?? new Float32Array(0));
    const total = partes.reduce((suma, parte) => suma + parte.length, 0);
    const concatenado = new Float32Array(total);
    let cursor = 0;
    for (const parte of partes) {
      concatenado.set(parte, cursor);
      cursor += parte.length;
    }
    expect(Array.from(concatenado)).toEqual(Array.from(referencia[0]!));
  });
});

describe('masterizarCanales', () => {
  it('sube el habla al objetivo y contiene los picos con el limitador', () => {
    const tasa = 8000;
    // Habla suave (0.05 ≈ -26 dBFS) con picos aislados a 0.95 (≈ -0.45 dBFS).
    const canal = new Float32Array(8000 * 3).fill(0.05);
    canal[100] = 0.95;
    canal[5000] = -0.9;
    const antes = medirRmsDb([canal], tasa);
    const resultado = masterizarCanales([canal], tasa, { objetivoRmsDb: -18, picoMaximoDbfs: -1 });
    const despues = medirRmsDb(resultado.canales, tasa);
    expect(antes).toBeLessThan(-20);
    expect(resultado.gananciaDb).toBeGreaterThan(5);
    expect(despues).toBeGreaterThan(antes + 5);
    expect(resultado.picoFinalDbfs).toBeLessThanOrEqual(-1 + 0.05);
    expect(resultado.canales[0]!.length).toBe(canal.length);
    // El original no se muta.
    expect(canal[0]).toBeCloseTo(0.05, 6);
  });

  it('un audio silencioso no cambia y reporta -Infinity', () => {
    const silencio = new Float32Array(8000);
    const resultado = masterizarCanales([silencio], 8000, { objetivoRmsDb: -18, picoMaximoDbfs: -1 });
    expect(resultado.gananciaDb).toBe(0);
    expect(resultado.rmsMedidoDb).toBe(-Infinity);
    expect(resultado.picoFinalDbfs).toBe(-Infinity);
  });

  it('limitarCanales con dos canales enlazados mantiene el techo en ambos', () => {
    const tasa = 8000;
    const izquierdo = new Float32Array(4000).fill(0.2);
    const derecho = new Float32Array(4000).fill(-0.2);
    izquierdo[500] = 0.99;
    derecho[500] = -0.99;
    const limitados = limitarCanales([izquierdo, derecho], tasa, -1);
    expect(limitados).toHaveLength(2);
    expect(medirPicoDb(limitados)).toBeLessThanOrEqual(-1 + 0.05);
    expect(limitados[0]![500]).toBeCloseTo(limitados[1]![500]! * -1, 5);
    // El techo en lineal es 10^(-1/20) ≈ 0.891.
    expect(Math.abs(limitados[0]![500]!)).toBeLessThanOrEqual(dbALineal(-1) + 0.001);
  });
});
