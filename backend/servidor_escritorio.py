"""Punto de entrada del backend empaquetado para la app de escritorio (ADR-021).

Electron lo arranca como proceso hijo y le pasa por entorno (`TELAR_*`) el
puerto libre, la carpeta de datos del usuario, los modelos Whisper incluidos
y los binarios de FFmpeg incluidos. No abre consola ni ventana: sirve la API
en 127.0.0.1 y muere cuando Electron lo cierra.
"""

from __future__ import annotations

import os
import sys

import uvicorn

from app.config import Ajustes
from app.main import crear_app


def _redirigir_salida() -> None:
    """En un ejecutable sin consola stdout/stderr son None: se mandan al log
    que indique Electron (TELAR_LOG_ARCHIVO) o a NUL."""
    if sys.stdout is not None and sys.stderr is not None:
        return
    ruta = os.environ.get("TELAR_LOG_ARCHIVO")
    try:
        archivo = open(ruta, "a", encoding="utf-8", buffering=1) if ruta else open("NUL", "w", encoding="utf-8")
    except OSError:
        archivo = open("NUL", "w", encoding="utf-8")
    if sys.stdout is None:
        sys.stdout = archivo
    if sys.stderr is None:
        sys.stderr = archivo


def main() -> None:
    ajustes = Ajustes()
    aplicacion = crear_app(ajustes)
    uvicorn.run(
        aplicacion,
        host=ajustes.host,
        port=ajustes.puerto,
        log_level="info",
        access_log=False,
    )


if __name__ == "__main__":
    _redirigir_salida()
    main()
