#!/usr/bin/env python
"""
CLI runner for the AgroSat NDVI scheduler.

Run from the backend directory:
    python scripts/run_ndvi_scheduler.py

This is a standalone process — does not start uvicorn or the FastAPI app.
"""

import logging
import signal
import sys
import time

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(name)s | %(message)s",
)
logger = logging.getLogger("ndvi-scheduler")


def main():
    logger.info("🚀 AgroSat NDVI Scheduler (standalone process)")
    logger.info("ℹ️  This process handles NDVI fetch scheduling only.")
    logger.info("ℹ️  FastAPI web process is NOT started by this script.")

    from scheduler import start_scheduler, stop_scheduler

    start_scheduler(immediate_run=True)

    shutdown_requested = False

    def handle_signal(signum, frame):
        nonlocal shutdown_requested
        if shutdown_requested:
            logger.warning("⚠️  Повторный сигнал прерывания, принудительный выход")
            sys.exit(1)
        shutdown_requested = True
        logger.info("🛑 Получен сигнал завершения, останавливаю планировщик...")
        stop_scheduler()
        logger.info("👋 NDVI Scheduler завершён")
        sys.exit(0)

    signal.signal(signal.SIGINT, handle_signal)
    signal.signal(signal.SIGTERM, handle_signal)

    logger.info("✅ NDVI Scheduler работает. Нажмите Ctrl+C для остановки.")

    try:
        while not shutdown_requested:
            time.sleep(1)
    except KeyboardInterrupt:
        handle_signal(None, None)


if __name__ == "__main__":
    main()
