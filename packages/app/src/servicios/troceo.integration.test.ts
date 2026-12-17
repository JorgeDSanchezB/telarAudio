/**
 * Prueba de integración REAL del tejido por trozos contra el backend local
 * (FFmpeg/transcodificar + Range HTTP). Se salta salvo que se pida:
 *
 *   TELAR_INTEGRACION_BACKEND=1 npx vitest run packages/app/src/servicios/troceo.integration.test.ts
 *
 * No usa Whisper (la transcripción se prueba en backend/tests): valida el
 * ciclo completo de voz remota → limpieza → trozos → medición → masterizado
 * con limitador → WAV final registrado en la biblioteca.
 */

import { describe, expect, it } from 'vitest';
import { medirPicoDb, medirRmsDb } from '@telar/nodos';
import configPorDefecto from '../config/config.default.json';
import { cargarConfig } from '../config/cargarConfig';
import { presetExpres } from './expres';
import type { ModulosExpres, PlanGrafoExpres } from './expres';
import { crearEstudio } from './estudio';
import { tejerPorTrozos } from './troceo';
import { parsearCabeceraWav, pcm16AFloat32Mono } from './trozos';

const ejecutar = process.env.TELAR_INTEGRACION_BACKEND === '1';

function crearWavSintetico(duracionS: number, tasa: number): Uint8Array {
  const muestras = Math.round(duracionS * tasa);
  const pcm = new Uint8Array(muestras * 2);
  const vista = new DataView(pcm.buffer);
  for (let i = 0; i < muestras; i += 1) {
    // "Voz" suave (-26 dBFS) con picos aislados cerca de 0 dBFS: el caso que
    // antes dejaba la normalización por pico con la voz baja.
    const tiempo = i / tasa;
    let valor = 0.05 * Math.sin(2 * Math.PI * 220 * tiempo);
    if (i % (tasa * 2) === 100) valor = 0.95;
    if (i % (tasa * 3) === 200) valor = -0.9;
    vista.setInt16(i * 2, Math.max(-32768, Math.min(32767, Math.round(valor * 32767))), true);
  }
  const wav = new Uint8Array(44 + pcm.length);
  const cabecera = new DataView(wav.buffer);
  const ascii = (offset: number, texto: string): void => {
    for (let i = 0; i < texto.length; i += 1) wav[offset + i] = texto.charCodeAt(i);
  };
  ascii(0, 'RIFF');
  cabecera.setUint32(4, 36 + pcm.length, true);
  ascii(8, 'WAVE');
  ascii(12, 'fmt ');
  cabecera.setUint32(16, 16, true);
  cabecera.setUint16(20, 1, true);
  cabecera.setUint16(22, 1, true);
  cabecera.setUint32(24, tasa, true);
  cabecera.setUint32(28, tasa * 2, true);
  cabecera.setUint16(32, 2, true);
  cabecera.setUint16(34, 16, true);
  ascii(36, 'data');
  cabecera.setUint32(40, pcm.length, true);
  wav.set(pcm, 44);
  return wav;
}

describe.skipIf(!ejecutar)('tejido por trozos (integración con backend real)', () => {
  it('teje un audio largo por trozos y lo masteriza al objetivo de sonoridad', async () => {
    const resultadoConfig = cargarConfig(configPorDefecto);
    if (!resultadoConfig.ok) throw new Error(resultadoConfig.error);
    const config = structuredClone(resultadoConfig.config);
    config.backend.url = 'http://127.0.0.1:8000';
    config.audio.trozos.duracionTrozoMs = 10_000;
    config.audio.trozos.maxBytesLecturaMb = 2;
    const preset = presetExpres(config, 'cuentacuentos');
    const estudio = crearEstudio(config);

    const duracionS = 35;
    const wav = crearWavSintetico(duracionS, 48_000);
    const meta = await estudio.activos.poner(new Blob([wav as unknown as BlobPart], { type: 'audio/wav' }), {
      nombre: 'prueba-larga.wav',
      mime: 'audio/wav',
      duracionMs: duracionS * 1000,
      tasaMuestreo: 48_000,
      canales: 1,
      bytes: wav.length,
      origen: 'subida',
    });

    const modulos: ModulosExpres = {
      limpieza: true,
      transcripcion: false,
      muletillas: false,
      sfx: false,
      musica: false,
      masterizado: true,
    };
    const plan = {
      nodos: [
        { id: 'n-fuente', tipo: 'fuente-audio' },
        { id: 'n-limpieza', tipo: 'limpieza-ruido' },
        { id: 'n-ganancia', tipo: 'ganancia' },
      ],
      conexiones: [],
      idNodoFinal: 'n-ganancia',
      idNodoTranscripcion: null,
      etapas: [],
    } as unknown as PlanGrafoExpres;

    const etapas: string[] = [];
    const resultado = await tejerPorTrozos({
      estudio,
      config,
      preset,
      modulos,
      plan,
      idActivoVoz: meta.id,
      idPistaMusical: '',
      marcarEtapa: (tipo, estado) => {
        etapas.push(`${tipo}:${estado}`);
      },
      senal: AbortSignal.timeout(180_000),
    });

    expect(resultado.idActivoFinal.startsWith('troceado-')).toBe(true);
    expect(resultado.idDatoTranscripcion).toBeNull();
    expect(etapas).toContain('fuente-audio:listo');
    expect(etapas).toContain('limpieza-ruido:listo');
    expect(etapas).toContain('ganancia:listo');

    const blob = await estudio.activos.obtenerBytes(resultado.idActivoFinal);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const cabecera = parsearCabeceraWav(bytes);
    expect(cabecera.tasaMuestreo).toBe(48_000);
    expect(cabecera.canales).toBe(1);
    expect(Math.abs(cabecera.duracionMs - duracionS * 1000)).toBeLessThanOrEqual(50);

    const pcm = bytes.subarray(cabecera.desplazamientoDatos, cabecera.desplazamientoDatos + cabecera.bytesDatos);
    const muestras = pcm16AFloat32Mono(pcm, 1, 0, Math.floor(cabecera.bytesDatos / 2));
    const rms = medirRmsDb([muestras], 48_000);
    const pico = medirPicoDb([muestras]);
    // Objetivo del preset cuentacuentos: -19 dBFS RMS con techo de -1 dBFS.
    expect(rms).toBeGreaterThan(preset.masterizado.objetivoRmsDb - 2);
    expect(rms).toBeLessThan(preset.masterizado.objetivoRmsDb + 2);
    expect(pico).toBeLessThanOrEqual(preset.masterizado.picoMaximoDbfs + 0.1);
  }, 180_000);
});
