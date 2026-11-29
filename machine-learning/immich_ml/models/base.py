from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Hashable
from dataclasses import dataclass
from pathlib import Path
from shutil import rmtree
from threading import Lock
from time import monotonic
from typing import Any, ClassVar, Self

from huggingface_hub import snapshot_download

import immich_ml.sessions.ann.loader
import immich_ml.sessions.rknn as rknn
from immich_ml.sessions.ort import OrtSession

from ..config import clean_name, log, settings
from ..schemas import (
    ModelDescription,
    ModelFormat,
    ModelIdentity,
    ModelSession,
    ModelSource,
    ModelTask,
    ModelType,
    Options,
)
from ..sessions.ann import AnnSession
from ..sessions.policy import ShapePolicy
from .constants import get_model_source
from .fingerprint import fingerprint

# Written in the folder of a repository once all of its files are downloaded: the models of a repository (the detection
# and recognition of faces, both encoders of CLIP) share it, and one has its own file before the others' are complete
DOWNLOADED_MARKER = ".immich-downloaded"

# One download of a repository at a time: a model whose repository another one downloads waits for it
_download_locks: dict[Path, Lock] = {}
_download_locks_lock = Lock()


def _download_lock(cache_dir: Path) -> Lock:
    with _download_locks_lock:
        return _download_locks.setdefault(cache_dir.resolve(), Lock())


_IGNORED_PATTERNS: dict[ModelFormat, list[str]] = {
    ModelFormat.ONNX: ["*.armnn", "*.rknn"],
    ModelFormat.ARMNN: ["*.rknn"],
    ModelFormat.RKNN: ["*.armnn"],
}


class InferenceModel[O: Options](ABC):
    depends: ClassVar[list[ModelIdentity]]
    identity: ClassVar[ModelIdentity]
    sources: ClassVar[tuple[ModelSource, ...]]
    # the shapes this model feeds, which pick the artifact and tell the engine what it may pin
    shape_policy: ShapePolicy = ShapePolicy()
    # how many threads one run takes for CPU inference: one, as runs at once do more than threads within a run (on 4
    # cores, 4 runs of one thread did 30-85% more than one of 4, misc/measure/models.py): the server runs as many at
    # once as the cores and the memory allow
    threads: ClassVar[int] = 1
    # the models of the repository whose results go together with this one's (both encoders of CLIP): they share a
    # fingerprint
    paired: ClassVar[tuple[ModelType, ...]] = ()
    # when loading it failed last (monotonic seconds), None while it did not
    load_failed_at: float | None = None

    def __init__(
        self,
        model_name: str,
        cache_dir: Path | str | None = None,
        model_format: ModelFormat | None = None,
        session: ModelSession | None = None,
    ) -> None:
        self.loaded = session is not None
        self.load_attempts = 0
        self._fingerprint: str | None = None
        self._load_lock = Lock()
        self.model_name = clean_name(model_name)
        self.cache_dir = Path(cache_dir) if cache_dir is not None else self._cache_dir_default
        self.model_format = model_format if model_format is not None else self._model_format_default
        if session is not None:
            self.session = session

    @classmethod
    def graph(cls, options: O) -> Hashable:
        """What of its options the graph is built for: an instance serves only requests that agree on it."""
        return None

    @classmethod
    def create(cls, model_name: str, options: O) -> Self:
        return cls(model_name)

    def download(self) -> None:
        if self.cached:
            return
        with _download_lock(self.cache_dir):
            if self.cached:  # downloaded by another model of the repository meanwhile
                return
            model_type = self.model_type.replace("-", " ")
            # files of an earlier download, which may have stopped half way: the download completes them
            partial = self.model_path.is_file()
            log.info(f"Downloading {model_type} model '{self.model_name}' to {self.model_dir}. This may take a while.")
            try:
                snapshot_download(
                    f"{settings.model_organization}/{self.model_name}",
                    revision=settings.model_revision,
                    cache_dir=self.cache_dir,
                    local_dir=self.cache_dir,
                    ignore_patterns=_IGNORED_PATTERNS.get(self.model_format, []),
                )
            except Exception as e:
                if not partial:
                    raise
                # offline, with the files of a version that did not mark downloads: load them as they are
                log.warning(f"Could not check the files of model '{self.model_name}', loading them as they are: {e}")
                return
            if self.model_path.is_file():
                (self.cache_dir / DOWNLOADED_MARKER).write_text(f"{settings.model_revision}\n")
            if not self.cached:  # the repository has nothing in this format, which is what sends a model back to ONNX
                raise FileNotFoundError(f"Model file not found: {self.model_path}")

    def load(self) -> None:
        with self._load_lock:  # two requests may arrive for a model neither has loaded
            if self.loaded:
                return
            self.load_attempts += 1

            try:
                self.download()
                attempt = f"Attempt #{self.load_attempts} to load" if self.load_attempts > 1 else "Loading"
                log.info(f"{attempt} {self.model_type.replace('-', ' ')} model '{self.model_name}' to memory")
                self.session = self._load()
                self._fingerprint = fingerprint(self.cache_dir, self.fingerprint_dirs)
            except Exception:
                self.load_failed_at = monotonic()
                raise
            self.load_failed_at = None
            # the attempts that failed in a row: a model loaded again after it was unloaded (for memory, or its ttl)
            # did not fail
            self.load_attempts = 0
            self.loaded = True

    def unload(self) -> None:
        with self._load_lock:
            if self.loaded:
                del self.session
                self.loaded = False
                self._fingerprint = None

    def build(self) -> None:
        self.load()
        self.session.warm()

    def predict(self, *inputs: Any, options: O) -> Any:
        self.load()
        return self._predict(*inputs, options=options)

    @abstractmethod
    def _predict(self, *inputs: Any, **model_kwargs: Any) -> Any: ...

    def _load(self) -> ModelSession:
        return self._make_session()

    def clear_cache(self) -> None:
        if not self.cache_dir.exists():
            log.warning(
                f"Attempted to clear cache for model '{self.model_name}', but cache directory does not exist",
            )
            return
        if not rmtree.avoids_symlink_attacks:
            raise RuntimeError("Attempted to clear cache, but rmtree is not safe on this platform")

        if self.cache_dir.is_dir():
            log.info(f"Cleared cache directory for model '{self.model_name}'.")
            rmtree(self.cache_dir)
        else:
            log.warning(
                (
                    f"Encountered file instead of directory at cache path "
                    f"for '{self.model_name}'. Removing file and replacing with a directory."
                ),
            )
            self.cache_dir.unlink()
        self.cache_dir.mkdir(parents=True, exist_ok=True)

    @property
    def fingerprint_dirs(self) -> list[Path]:
        return [self.cache_dir / model_type.value for model_type in self.paired] if self.paired else [self.model_dir]

    @property
    def fingerprint(self) -> str:
        """The SHA-256 of the files the results depend on (see `fingerprint.py`), worked out as the model loads."""
        if self._fingerprint is None:
            self._fingerprint = fingerprint(self.cache_dir, self.fingerprint_dirs)
        return self._fingerprint

    def describe(self, name: str) -> ModelDescription:
        """What made a result, for the server to keep with it."""
        return {"name": name, "fingerprint": self.fingerprint, "format": self.model_format.value}

    def _make_session(self) -> ModelSession:
        match self.model_format:
            case ModelFormat.ARMNN:
                return AnnSession(self.model_path)
            case ModelFormat.ONNX:
                return OrtSession(self.model_path, self.shape_policy, threads=self.threads)
            case ModelFormat.RKNN:
                return rknn.RknnSession(self.model_path)

    @property
    def model_dir(self) -> Path:
        return self.cache_dir / self.model_type.value

    @property
    def model_path(self) -> Path:
        if self.model_format == ModelFormat.RKNN:
            return rknn.model_path(self.model_dir, self.shape_policy.label)
        return self.model_dir / f"model.{self.model_format}"

    @property
    def model_task(self) -> ModelTask:
        return self.identity[1]

    @property
    def model_type(self) -> ModelType:
        return self.identity[0]

    @property
    def cache_dir(self) -> Path:
        return self._cache_dir

    @cache_dir.setter
    def cache_dir(self, cache_dir: Path) -> None:
        self._cache_dir = cache_dir

    @property
    def _cache_dir_default(self) -> Path:
        cache_dir = settings.cache_folder / self.model_task.value / self.model_name
        return cache_dir if settings.legacy_models else cache_dir / settings.model_revision

    @property
    def cached(self) -> bool:
        """Whether the files of the model are all there: its own, and the download of its repository completed."""
        return self.model_path.is_file() and (self.cache_dir / DOWNLOADED_MARKER).is_file()

    @property
    def model_format(self) -> ModelFormat:
        return self._model_format

    @model_format.setter
    def model_format(self, model_format: ModelFormat) -> None:
        log.debug(f"Setting model format to {model_format}")
        self._model_format = model_format

    @property
    def _model_format_default(self) -> ModelFormat:
        if rknn.is_available:
            return ModelFormat.RKNN
        elif immich_ml.sessions.ann.loader.is_available and settings.ann:
            return ModelFormat.ARMNN
        else:
            return ModelFormat.ONNX


@dataclass(frozen=True)
class InferenceEntry[O: Options]:
    model: type[InferenceModel[O]]
    name: str
    options: O

    def __post_init__(self) -> None:
        if get_model_source(self.name) not in self.model.sources:
            raise ValueError(f"'{self.name}' is not a model {self.model.__name__} runs")

    def __str__(self) -> str:
        return f"{self.model.__name__}(name={self.name!r}, options={self.options})"
