import os

from gunicorn.arbiter import Arbiter
from gunicorn.workers.base import Worker

from immich_ml import deaths
from immich_ml.config import LOG_CONFIG

device_ids = os.environ.get("MACHINE_LEARNING_DEVICE_IDS", "0").replace(" ", "").split(",")
env = os.environ

logconfig_dict = LOG_CONFIG


# Round-robin device assignment for each worker
def pre_fork(arbiter: Arbiter, _: Worker) -> None:
    env["MACHINE_LEARNING_DEVICE_ID"] = device_ids[len(arbiter.WORKERS) % len(device_ids)]


# what a worker was running when it died, and whether it was killed for memory (see deaths.py)
def child_exit(_: Arbiter, worker: Worker) -> None:
    deaths.worker_exited(worker.pid)


def on_exit(_: Arbiter) -> None:
    deaths.master_exited()


def on_starting(_: Arbiter) -> None:
    deaths.master_started()
