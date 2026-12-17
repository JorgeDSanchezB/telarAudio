/**
 * Pruebas de las funciones puras de análisis (muletillas, tensión, SFX,
 * música): 100 % Node, sin servicios. Casos de las recetas de los contratos
 * en docs/pending/.
 */

import { describe, expect, it } from 'vitest';
import { detectarMuletillas, planSinMuletillas } from './muletillas';
import { calcularCurvaTension, comoTension } from './tension';
import { planSfx } from './sfx';
import type { EfectoCatalogo } from './sfx';
import {
  elegirPistaPorTension,
  gananciaMusicaRelativaDb,
  planMusica,
  seleccionarSeccionesMusica,
  ventanasConVoz,
} from './musica';
import type { ParametrosMusica, PistaMusicalCandidata } from './musica';
import type { TranscripcionV1 } from './transcripcion';

function transcripcion(palabras: Array<[string, number, number]>, duracionMs: number): TranscripcionV1 {
  return {
    tipoDato: 'transcripcion/v1',
    idioma: 'es',
    modelo: 'tiny',
    duracionMs,
    segmentos: [
      {
        inicioMs: palabras[0]?.[1] ?? 0,
        finMs: palabras[palabras.length - 1]?.[2] ?? duracionMs,
        texto: palabras.map((p) => p[0]).join(' '),
        palabras: palabras.map(([palabra, inicioMs, finMs]) => ({ palabra, inicioMs, finMs })),
      },
    ],
  };
}

describe('detectarMuletillas / planSinMuletillas', () => {
  const base = transcripcion(
    [
      ['La', 0, 200],
      ['noche', 200, 600],
      ['eh,', 900, 1100], // muletilla con pausas a ambos lados (300 ms)
      ['caía', 1400, 1800],
      ['sobre', 1800, 2100],
      ['el', 2100, 2200],
      ['pueblo.', 2200, 2600],
    ],
    2600,
  );

  it('detecta solo muletillas del catálogo, normalizando puntuación', () => {
    const detecciones = detectarMuletillas(base, ['eh'], {
      pausaMinimaMs: 250,
      fundidoMs: 25,
      modo: 'solo_pausas',
    });
    expect(detecciones).toHaveLength(1);
    expect(detecciones[0]!.palabra.palabra).toBe('eh,');
    expect(detecciones[0]!.pausaAntesMs).toBe(300);
    expect(detecciones[0]!.pausaDespuesMs).toBe(300);
  });

  it('modo seguro respeta pausaMinimaMs: pausa corta no se corta', () => {
    const pegada = transcripcion(
      [
        ['La', 0, 200],
        ['eh', 210, 400], // pegada a la palabra anterior (10 ms)
        ['noche', 410, 800],
      ],
      800,
    );
    const detecciones = detectarMuletillas(pegada, ['eh'], {
      pausaMinimaMs: 250,
      fundidoMs: 25,
      modo: 'solo_pausas',
    });
    expect(detecciones).toHaveLength(0);
  });

  it('modo agresivo corta aunque esté pegada', () => {
    const pegada = transcripcion(
      [
        ['La', 0, 200],
        ['eh', 210, 400],
        ['noche', 410, 800],
      ],
      800,
    );
    const detecciones = detectarMuletillas(pegada, ['eh'], {
      pausaMinimaMs: 250,
      fundidoMs: 25,
      modo: 'siempre',
    });
    expect(detecciones).toHaveLength(1);
  });

  it('el plan conserva el complemento y cierra huecos con crossfade', () => {
    const plan = planSinMuletillas(base, ['eh'], {
      pausaMinimaMs: 250,
      fundidoMs: 25,
      modo: 'solo_pausas',
    });
    expect(plan.detecciones).toHaveLength(1);
    expect(plan.msEliminados).toBe(200);
    expect(plan.duracionResultadoMs).toBe(2400);
    // Dos tramos: [0,900) y [1100,2600) desplazado a 900.
    expect(plan.tramos).toHaveLength(2);
    expect(plan.tramos[0]).toMatchObject({ offsetMs: 0, duracionMs: 900, inicioResultadoMs: 0 });
    expect(plan.tramos[1]).toMatchObject({ offsetMs: 1100, duracionMs: 1500, inicioResultadoMs: 900 });
    expect(plan.tramos[0]!.fundidoSalidaMs).toBe(25);
    expect(plan.tramos[1]!.fundidoEntradaMs).toBe(25);
  });

  it('la revisión excluye palabras por índice (aprobar/rechazar)', () => {
    const revisada: TranscripcionV1 = { ...base, revision: { excluirMuletillas: [2] } };
    const plan = planSinMuletillas(revisada, ['eh'], {
      pausaMinimaMs: 250,
      fundidoMs: 25,
      modo: 'solo_pausas',
    });
    expect(plan.detecciones).toHaveLength(0);
    expect(plan.msEliminados).toBe(0);
  });
});

describe('calcularCurvaTension', () => {
  it('produce puntos por ventana dentro de 0..100 con suavizado', () => {
    const narracion = transcripcion(
      [
        ['Todo', 0, 300],
        ['empezó', 300, 700],
        ['aquella', 700, 1000],
        ['noche', 1000, 1400],
        ['calma.', 1400, 1800],
      ],
      60_000,
    );
    const curva = calcularCurvaTension(narracion, { granularidadS: 30 });
    expect(curva.tipoDato).toBe('tension/v1');
    expect(curva.corregible).toBe(true);
    expect(curva.motor).toBe('heuristica');
    expect(curva.puntos).toHaveLength(2); // 60 s / 30 s
    for (const punto of curva.puntos) {
      expect(punto.tension).toBeGreaterThanOrEqual(0);
      expect(punto.tension).toBeLessThanOrEqual(100);
      expect(punto.animo).toBeTruthy();
    }
    // La primera ventana (con voz) supera a la segunda (silencio decae).
    expect(curva.puntos[0]!.tension).toBeGreaterThan(curva.puntos[1]!.tension);
  });

  it('es determinista: misma entrada, misma curva', () => {
    const narracion = transcripcion(
      [
        ['Una', 0, 200],
        ['prueba.', 200, 600],
      ],
      30_000,
    );
    const a = calcularCurvaTension(narracion, { granularidadS: 30 });
    const b = calcularCurvaTension(narracion, { granularidadS: 30 });
    expect(a).toEqual(b);
  });

  it('comoTension valida la forma y rechaza contenidos ajenos', () => {
    expect(comoTension({ tipoDato: 'otro', puntos: [] })).toBeNull();
    expect(comoTension('texto')).toBeNull();
    expect(comoTension({ tipoDato: 'tension/v1', puntos: [{ inicioMs: 0, tension: 50 }] })).not.toBeNull();
  });
});

describe('planSfx', () => {
  const catalogo: EfectoCatalogo[] = [
    { id: 'trueno', nombre: 'Trueno', ruta: '/sfx/trueno.wav', terminos: ['trueno', 'rayo'] },
    { id: 'campana', nombre: 'Campana', ruta: '/sfx/campana.wav', terminos: ['campana'] },
  ];

  it('coloca cada efecto al fin de su palabra, con plural tolerado', () => {
    const narracion = transcripcion(
      [
        ['Un', 0, 150],
        ['trueno', 150, 700],
        ['retumbó', 700, 1200],
        ['y', 1200, 1300],
        ['campanas', 1300, 1800],
      ],
      2000,
    );
    const plan = planSfx(narracion, catalogo, {
      gananciaSfxDb: -12,
      desplazamientoMs: 0,
      separacionMinimaMs: 0,
    });
    expect(plan.activas).toHaveLength(2);
    expect(plan.activas[0]).toMatchObject({ efecto: catalogo[0], enMs: 700 });
    expect(plan.activas[1]).toMatchObject({ efecto: catalogo[1], enMs: 1800 });
  });

  it('el desplazamiento mueve las colocaciones (y nunca a negativo)', () => {
    const narracion = transcripcion(
      [
        ['rayo', 0, 400],
        ['final.', 400, 900],
      ],
      900,
    );
    const plan = planSfx(narracion, catalogo, {
      gananciaSfxDb: -12,
      desplazamientoMs: -1000,
      separacionMinimaMs: 0,
    });
    expect(plan.activas[0]!.enMs).toBe(0);
  });

  it('la revisión desactiva por índice de palabra manteniendo la lista estable', () => {
    const narracion = transcripcion(
      [
        ['Un', 0, 100],
        ['trueno', 100, 500],
        ['y', 500, 600],
        ['un', 600, 700],
        ['rayo', 700, 1100],
      ],
      1200,
    );
    const conRevision: TranscripcionV1 = { ...narracion, revision: { excluirMuletillas: [], desactivarSfx: [1] } };
    const plan = planSfx(conRevision, catalogo, {
      gananciaSfxDb: -12,
      desplazamientoMs: 0,
      separacionMinimaMs: 0,
    });
    expect(plan.colocaciones).toHaveLength(2); // sigue listando ambas
    expect(plan.activas).toHaveLength(1); // pero solo suena la activa
    expect(plan.activas[0]!.efecto.id).toBe('trueno');
    expect(plan.activas[0]!.indicePalabra).toBe(4);
  });

  it('una sola palabra basta: sin tildes, con plural y en minúsculas', () => {
    const magia: EfectoCatalogo[] = [
      {
        id: 'destello-magico',
        nombre: 'Destello mágico',
        ruta: '/sfx/destello-magico.mp3',
        terminos: ['mágico', 'destello'],
      },
    ];
    const narracion = transcripcion(
      [
        ['un', 0, 100],
        ['magico', 100, 400],
        ['brillo,', 400, 700],
        ['y', 700, 800],
        ['MÁGICOS', 800, 1100],
      ],
      1200,
    );
    const plan = planSfx(narracion, magia, {
      gananciaSfxDb: -10,
      desplazamientoMs: 0,
      separacionMinimaMs: 0,
    });
    expect(plan.activas.map((c) => c.efecto.id)).toEqual(['destello-magico', 'destello-magico']);
    expect(plan.activas.map((c) => c.enMs)).toEqual([400, 1100]);
  });

  it('si una palabra coincide con varios efectos suena UNO solo y alterna entre apariciones', () => {
    const truenos: EfectoCatalogo[] = [
      { id: 'trueno-cercano', nombre: 'Trueno cercano', ruta: '/sfx/trueno-cercano.mp3', terminos: ['trueno'] },
      { id: 'trueno-lejano', nombre: 'Trueno lejano', ruta: '/sfx/trueno-lejano.mp3', terminos: ['trueno'] },
    ];
    const narracion = transcripcion(
      [
        ['un', 0, 100],
        ['trueno', 100, 500],
        ['y', 6000, 6100],
        ['otro', 6100, 6400],
        ['trueno', 6400, 6800],
      ],
      7000,
    );
    const plan = planSfx(narracion, truenos, {
      gananciaSfxDb: -10,
      desplazamientoMs: 0,
      separacionMinimaMs: 4000,
    });
    // Una sola colocación por palabra (nunca los dos truenos a la vez).
    expect(plan.activas).toHaveLength(2);
    expect(plan.activas[0]!.efecto.id).toBe('trueno-cercano');
    expect(plan.activas[1]!.efecto.id).toBe('trueno-lejano');
  });

  it('la separación mínima evita dobles disparos del mismo grupo («destello mágico»)', () => {
    const magia: EfectoCatalogo[] = [
      { id: 'destello-magico', nombre: 'Destello mágico', ruta: '/sfx/destello-magico.mp3', terminos: ['destello', 'mágico'] },
    ];
    const narracion = transcripcion(
      [
        ['un', 0, 100],
        ['destello', 100, 400],
        ['mágico', 400, 700],
        ['y', 8000, 8100],
        ['otro', 8100, 8400],
        ['destello', 8400, 8800],
      ],
      9000,
    );
    const plan = planSfx(narracion, magia, {
      gananciaSfxDb: -10,
      desplazamientoMs: 0,
      separacionMinimaMs: 4000,
    });
    // «destello» + «mágico» en la misma frase = un solo golpe; 8 s después sí repite.
    expect(plan.activas.map((c) => c.enMs)).toEqual([400, 8800]);
  });

  it('un efecto puede alargar su separación mínima (ambientes largos)', () => {
    const lluvia: EfectoCatalogo[] = [
      {
        id: 'lluvia-constante',
        nombre: 'Lluvia constante',
        ruta: '/sfx/lluvia-constante.mp3',
        terminos: ['lluvia'],
        separacionMinimaMs: 30_000,
      },
    ];
    const narracion = transcripcion(
      [
        ['lluvia', 0, 500],
        ['y', 9000, 9100],
        ['lluvia', 9100, 9500],
      ],
      10_000,
    );
    const plan = planSfx(narracion, lluvia, {
      gananciaSfxDb: -10,
      desplazamientoMs: 0,
      separacionMinimaMs: 4000,
    });
    expect(plan.activas).toHaveLength(1);
  });

  it('variantes hermanas no suenan encima (rugido de bestia / dragón en la misma frase)', () => {
    const rugidos: EfectoCatalogo[] = [
      { id: 'rugido-de-bestia', nombre: 'Rugido de bestia', ruta: '/sfx/rugido-de-bestia.mp3', terminos: ['rugido', 'bestia'] },
      { id: 'rugido-de-dragon', nombre: 'Rugido de dragón', ruta: '/sfx/rugido-de-dragon.mp3', terminos: ['rugido', 'dragón'] },
    ];
    const narracion = transcripcion(
      [
        ['el', 0, 100],
        ['rugido', 100, 400],
        ['del', 400, 500],
        ['dragón', 500, 800],
      ],
      1000,
    );
    const plan = planSfx(narracion, rugidos, {
      gananciaSfxDb: -10,
      desplazamientoMs: 0,
      separacionMinimaMs: 4000,
    });
    expect(plan.activas).toHaveLength(1);
    expect(plan.activas[0]!.efecto.id).toBe('rugido-de-bestia');
  });
});

describe('planMusica / ventanasConVoz', () => {
  const CALMA: PistaMusicalCandidata = { id: 'calma', duracionMs: 12_000, bandaTension: [0, 35] };
  const BATALLA: PistaMusicalCandidata = { id: 'batalla', duracionMs: 12_000, bandaTension: [70, 100] };
  const PARAMS: ParametrosMusica = {
    gananciaMusicaDb: -18,
    ducking: false,
    gananciaDuckingDb: -8,
    fundidoMs: 250,
    crucePistasMs: 1500,
    duracionMinimaSeccionMs: 5000,
  };

  it('cambia de pista según la banda de tensión y hace loop dentro de la sección', () => {
    const curva = {
      tipoDato: 'tension/v1' as const,
      corregible: true as const,
      motor: 'heuristica' as const,
      puntos: [
        { inicioMs: 0, tension: 20 },
        { inicioMs: 10_000, tension: 80 },
      ],
    };
    const plan = planMusica(curva, 30_000, [CALMA, BATALLA], PARAMS);
    expect(plan.duracionTotalMs).toBe(30_000);
    expect(plan.secciones).toEqual([
      { inicioMs: 0, finMs: 10_000, pistaId: 'calma' },
      { inicioMs: 10_000, finMs: 30_000, pistaId: 'batalla' },
    ]);
    // Sección calma: 0–10k (bloque). Sección batalla: 10k, 22k (loop de 12k) → 3 tramos.
    expect(plan.tramos.map((t) => t.inicioMs)).toEqual([0, 10_000, 22_000]);
    expect(plan.tramos.map((t) => t.pistaId)).toEqual(['calma', 'batalla', 'batalla']);
    // El tramo de alta tensión suena más fuerte que el de baja.
    expect(plan.tramos[1]!.gananciaDb).toBeGreaterThan(plan.tramos[0]!.gananciaDb);
    // El loop reinicia el offset de la pista dentro de la sección.
    expect(plan.tramos[2]!.offsetMs).toBe(0);
    // Crossfade de 1500 ms al entrar/salir de cada sección (no fundido corto).
    expect(plan.tramos[0]!.fundidoEntradaMs).toBe(1000); // fundidoMs*4 = 1000 (inicio)
    expect(plan.tramos[0]!.fundidoSalidaMs).toBe(1500);
    expect(plan.tramos[1]!.fundidoEntradaMs).toBe(1500);
    expect(plan.tramos[1]!.fundidoSalidaMs).toBe(250); // corte interno (loop)
    expect(plan.tramos[2]!.fundidoSalidaMs).toBe(1000); // fin de la última sección
  });

  it('respeta la duración mínima de sección (no cambia por un pico aislado)', () => {
    const curva = {
      tipoDato: 'tension/v1' as const,
      corregible: true as const,
      motor: 'heuristica' as const,
      puntos: [
        { inicioMs: 0, tension: 20 },
        { inicioMs: 4000, tension: 90 },
        { inicioMs: 6000, tension: 20 },
        { inicioMs: 20_000, tension: 90 },
      ],
    };
    // El pico de 4k–6k dura 2 s (< 5 s): no cambia de pista.
    const secciones = seleccionarSeccionesMusica(curva, 30_000, [CALMA, BATALLA], {
      duracionMinimaSeccionMs: 5000,
    });
    expect(secciones).toEqual([
      { inicioMs: 0, finMs: 20_000, pistaId: 'calma' },
      { inicioMs: 20_000, finMs: 30_000, pistaId: 'batalla' },
    ]);
    // Con la sección actual aún joven (< 5 s) tampoco cambia aunque el nuevo
    // bloque sea largo.
    const seccionesJoven = seleccionarSeccionesMusica(curva, 30_000, [CALMA, BATALLA], {
      duracionMinimaSeccionMs: 25_000,
    });
    expect(seccionesJoven).toEqual([{ inicioMs: 0, finMs: 30_000, pistaId: 'calma' }]);
  });

  it('elegirPistaPorTension elige la banda más cercana y desempata por centro', () => {
    const pistas: PistaMusicalCandidata[] = [
      { id: 'a', duracionMs: 1000, bandaTension: [0, 20] },
      { id: 'b', duracionMs: 1000, bandaTension: [30, 60] },
      { id: 'c', duracionMs: 1000, bandaTension: [60, 100] },
    ];
    expect(elegirPistaPorTension(10, pistas)?.id).toBe('a');
    expect(elegirPistaPorTension(45, pistas)?.id).toBe('b');
    expect(elegirPistaPorTension(95, pistas)?.id).toBe('c');
    // 25 está fuera de a (dist 5) y de b (dist 5): desempata el centro (a=10, b=45) → a.
    expect(elegirPistaPorTension(25, pistas)?.id).toBe('a');
    expect(elegirPistaPorTension(50, [])).toBeNull();
  });

  it('gananciaMusicaRelativaDb alinea la pista con la voz y tolera silencio', () => {
    // Voz a −21 dB, pista a −14 dB: para que suene 18 dB por debajo (−39 dB)
    // hay que aplicar −25 dB a la pista.
    expect(gananciaMusicaRelativaDb(-21, -14, -18)).toBeCloseTo(-25, 5);
    // Pista ya más baja que la voz: se sube lo justo.
    expect(gananciaMusicaRelativaDb(-21, -30, -18)).toBeCloseTo(-9, 5);
    // Sin medida (silencio): se queda la ganancia base.
    expect(gananciaMusicaRelativaDb(-Infinity, -14, -18)).toBe(-18);
    expect(gananciaMusicaRelativaDb(-21, -Infinity, -18)).toBe(-18);
  });

  it('aplica el ajusteDb de cada pista al nivel planificado', () => {
    const curva = {
      tipoDato: 'tension/v1' as const,
      corregible: true as const,
      motor: 'heuristica' as const,
      puntos: [{ inicioMs: 0, tension: 0 }],
    };
    const plan = planMusica(
      curva,
      10_000,
      [{ ...CALMA, ajusteDb: -5 }],
      PARAMS,
    );
    expect(plan.tramos[0]!.gananciaDb).toBeCloseTo(-18 + -5, 5);
  });

  it('el ducking baja la ganancia en las ventanas con voz', () => {
    const curva = {
      tipoDato: 'tension/v1' as const,
      corregible: true as const,
      motor: 'heuristica' as const,
      puntos: [{ inicioMs: 0, tension: 50 }],
    };
    const ventanas = [
      { desdeMs: 0, hastaMs: 4_000 },
      { desdeMs: 6_000, hastaMs: 10_000 },
    ];
    const plan = planMusica(
      curva,
      10_000,
      [{ id: 'larga', duracionMs: 30_000, bandaTension: [0, 100] }],
      { ...PARAMS, ducking: true },
      ventanas,
    );
    const conVoz = plan.tramos.find((t) => t.inicioMs === 0);
    // El hueco sin voz es el tramo que empieza justo tras la primera ventana
    // (4250 = 4000 + fundido 250); el que empieza en 5750 vuelve a tener voz.
    const sinVoz = plan.tramos.find((t) => t.inicioMs === 4250);
    expect(conVoz).toBeDefined();
    expect(sinVoz).toBeDefined();
    expect(conVoz!.gananciaDb).toBe(sinVoz!.gananciaDb - 8);
  });

  it('ventanasConVoz agrupa energía y funde ventanas pegadas', () => {
    const rms = new Float32Array([0.5, 0.5, 0.5, 0.0, 0.5, 0.5, 0.0, 0.0, 0.0, 0.0]);
    const ventanas = ventanasConVoz(rms, 100, { umbralRelativo: 0.06, paddingMs: 250 });
    // Dos grupos (0-300 y 400-600) con padding 250 ms se funden en una.
    expect(ventanas).toHaveLength(1);
    expect(ventanas[0]!.desdeMs).toBe(0);
    expect(ventanas[0]!.hastaMs).toBeGreaterThan(600);
  });

  it('ventanasConVoz con silencio total no abre ventanas', () => {
    expect(ventanasConVoz(new Float32Array(20), 100)).toHaveLength(0);
  });
});
