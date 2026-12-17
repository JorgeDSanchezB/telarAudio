"""Genera el icono de la app de escritorio (packages/escritorio/recursos/icono.ico).

Se dibuja a 1024 px y se guarda como .ico multi-tamaño (16..256) con los
colores de marca de Telar (fondo #131014, acento #e2a24a, terracota #dd7a45).
Uso: backend/.venv/Scripts/python.exe scripts/generar-icono.py
"""

from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw

RAIZ = Path(__file__).resolve().parent.parent
DESTINO = RAIZ / "packages" / "escritorio" / "recursos" / "icono.ico"

FONDO = (19, 16, 20, 255)
BORDE = (70, 59, 67, 255)
ACENTO = (226, 162, 74, 255)
ACENTO_CLARO = (239, 190, 99, 255)
TERRACOTA = (221, 122, 69, 255)
CREMA = (239, 233, 225, 255)


def dibujar(lado: int = 1024) -> Image.Image:
    imagen = Image.new("RGBA", (lado, lado), (0, 0, 0, 0))
    dibujo = ImageDraw.Draw(imagen)
    margen = round(lado * 0.04)
    radio = round(lado * 0.22)
    dibujo.rounded_rectangle(
        (margen, margen, lado - margen, lado - margen),
        radius=radio,
        fill=FONDO,
        outline=BORDE,
        width=round(lado * 0.02),
    )

    # Barras de forma de onda (el «telar» de sonido): 7 barras centradas.
    alturas = [0.20, 0.38, 0.62, 0.86, 0.62, 0.38, 0.20]
    colores = [TERRACOTA, ACENTO, ACENTO_CLARO, CREMA, ACENTO_CLARO, ACENTO, TERRACOTA]
    centro = lado / 2
    ancho_barra = lado * 0.072
    separacion = lado * 0.105
    alto_maximo = lado * 0.56
    for indice, (altura, color) in enumerate(zip(alturas, colores)):
        x = centro + (indice - 3) * separacion
        alto = alto_maximo * altura
        dibujo.rounded_rectangle(
            (x - ancho_barra / 2, centro - alto / 2, x + ancho_barra / 2, centro + alto / 2),
            radius=ancho_barra / 2,
            fill=color,
        )
    return imagen


def main() -> None:
    DESTINO.parent.mkdir(parents=True, exist_ok=True)
    grande = dibujar(1024)
    tamanos = [(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)]
    grande.save(DESTINO, format="ICO", sizes=tamanos)
    # PNG suelto para documentación / icono de ventana en Linux.
    grande.resize((256, 256), Image.LANCZOS).save(DESTINO.with_suffix(".png"))
    print(f"Icono generado: {DESTINO} ({DESTINO.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
