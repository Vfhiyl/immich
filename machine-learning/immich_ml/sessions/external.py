"""
A model whose weights are inside its protobuf, rewritten with its weights in a file beside it (ONNX external data),
reading it as a stream: the weights are copied from a mapping of the model to the file, never parsed into memory.

ONNX Runtime parses a model whose weights are inside it whole, then copies each weight into its own buffer: about
twice the model in memory while it prepares a graph (SigLIP2's text encoder, 1.1 GB, took 2.3 GB). From external
data it maps the weights instead (1.1 GB, the largest weight as it saves the graph). Formats: the protobuf encoding
(https://protobuf.dev/programming-guides/encoding/) and ONNX external data
(https://github.com/onnx/onnx/blob/main/docs/ExternalData.md): the initializers of the main graph
(ModelProto.graph = 7, GraphProto.initializer = 5) whose bytes are in TensorProto.raw_data (9) move to the file, with
external_data (13: location, offset, length) and data_location (14) = EXTERNAL (1). The rest of the model is copied
as it is: tensors of subgraphs, or written as typed fields rather than raw bytes, stay inside, which is still valid.
Weights already external (large models are published so: SigLIP2 ViT-L, SO400M, a file for each weight beside the
model) are copied to the file too, read through a mapping of theirs: their locations are relative to the model, which
the copy is not beside.
"""

import mmap
from collections.abc import Iterator
from pathlib import Path
from typing import BinaryIO

from google.protobuf.message import DecodeError

# smaller weights stay inside the protobuf (as ONNX's own conversion does by default)
MIN_BYTES = 1024
# where each weight starts in the data file: a page, so that it is mapped as it is
ALIGNMENT = 4096
LOCATION = "model.onnx.data"

_LENGTH_DELIMITED = 2
_MODEL_GRAPH, _GRAPH_INITIALIZER, _TENSOR_RAW_DATA, _TENSOR_EXTERNAL_DATA, _TENSOR_DATA_LOCATION = 7, 5, 9, 13, 14
_EXTERNAL = 1


def _varint(buffer: mmap.mmap, position: int) -> tuple[int, int]:
    result = shift = 0
    while True:
        if position >= len(buffer) or shift > 63:
            raise DecodeError("Truncated protobuf")
        byte = buffer[position]
        position += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, position
        shift += 7


def _encode_varint(value: int) -> bytes:
    out = bytearray()
    while True:
        byte, value = value & 0x7F, value >> 7
        out.append(byte | (0x80 if value else 0))
        if not value:
            return bytes(out)


def _fields(buffer: mmap.mmap, start: int, end: int) -> Iterator[tuple[int, int, int, int, int]]:
    """Each field in buffer[start:end]: number, wire type, where the field starts, where its value starts and ends"""
    position = start
    while position < end:
        field_start = position
        key, position = _varint(buffer, position)
        number, wire = key >> 3, key & 7
        match wire:
            case 0:
                _, value_end = _varint(buffer, position)
                value_start = position
            case 1:
                value_start, value_end = position, position + 8
            case 2:
                length, value_start = _varint(buffer, position)
                value_end = value_start + length
            case 5:
                value_start, value_end = position, position + 4
            case _:
                raise DecodeError(f"Unsupported protobuf wire type {wire}")
        if value_end > end:
            raise DecodeError("Truncated protobuf")
        yield number, wire, field_start, value_start, value_end
        position = value_end


def _message(number: int, payload: bytes) -> bytes:
    return _encode_varint(number << 3 | _LENGTH_DELIMITED) + _encode_varint(len(payload)) + payload


def _entry(key: str, value: str) -> bytes:
    return _message(_TENSOR_EXTERNAL_DATA, _message(1, key.encode()) + _message(2, value.encode()))


def _external_tensor(buffer: mmap.mmap, start: int, end: int, data: BinaryIO, directory: Path) -> bytes | None:
    """The tensor in buffer[start:end] with its raw bytes moved to `data`, or None to keep it as it is"""
    fields = list(_fields(buffer, start, end))
    if any(number in (_TENSOR_EXTERNAL_DATA, _TENSOR_DATA_LOCATION) for number, *_ in fields):
        return _moved_tensor(buffer, fields, data, directory)
    raw = next(((s, e) for number, wire, _, s, e in fields if number == _TENSOR_RAW_DATA and wire == 2), None)
    if raw is None or raw[1] - raw[0] < MIN_BYTES:
        return None
    offset = _append(data, memoryview(buffer)[raw[0] : raw[1]])
    kept = b"".join(buffer[f:e] for number, _, f, _, e in fields if number != _TENSOR_RAW_DATA)
    return kept + _location(offset, raw[1] - raw[0])


def _append(data: BinaryIO, payload: memoryview) -> int:
    """Writes `payload` to `data` at the next aligned offset; returns the offset"""
    offset = data.tell()
    offset += -offset % ALIGNMENT
    data.seek(offset)
    data.write(payload)
    return offset


def _location(offset: int, length: int) -> bytes:
    return (
        _entry("location", LOCATION)
        + _entry("offset", str(offset))
        + _entry("length", str(length))
        + _encode_varint(_TENSOR_DATA_LOCATION << 3)
        + _encode_varint(_EXTERNAL)
    )


def _moved_tensor(
    buffer: mmap.mmap, fields: list[tuple[int, int, int, int, int]], data: BinaryIO, directory: Path
) -> bytes:
    """A tensor whose bytes are in a file beside `directory`'s model, with them copied to `data`"""
    entries: dict[str, str] = {}
    for number, wire, _, start, end in fields:
        if number == _TENSOR_EXTERNAL_DATA and wire == _LENGTH_DELIMITED:
            pair = {n: bytes(buffer[s:e]).decode() for n, _, _, s, e in _fields(buffer, start, end)}
            entries[pair.get(1, "")] = pair.get(2, "")
    location = Path(entries.get("location", ""))
    if not location.parts or location.is_absolute() or ".." in location.parts:
        raise DecodeError(f"external data outside the model: {location}")
    path = directory / location
    if not path.is_file():
        raise DecodeError(f"external data missing: {location}")  # (a download cut short)
    start = int(entries.get("offset", "0"))
    with path.open("rb") as file, mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as source:
        length = int(entries["length"]) if "length" in entries else len(source) - start
        if start + length > len(source):
            raise DecodeError(f"external data cut short: {location}")
        offset = _append(data, memoryview(source)[start : start + length])
    kept = b"".join(
        buffer[f:e] for number, _, f, _, e in fields if number not in (_TENSOR_EXTERNAL_DATA, _TENSOR_DATA_LOCATION)
    )
    return kept + _location(offset, length)


def externalize(source: Path, destination: Path) -> Path:
    """
    `source` as `destination`/model.onnx with its weights in LOCATION beside it; returns the model. DecodeError when
    `source` is not a protobuf (a download cut short), as the preparation reports for ONNX Runtime
    """
    destination.mkdir(parents=True, exist_ok=True)
    model = bytearray()
    with (
        source.open("rb") as file,
        mmap.mmap(file.fileno(), 0, access=mmap.ACCESS_READ) as buffer,
        (destination / LOCATION).open("wb") as data,
    ):
        for number, wire, field_start, start, end in _fields(buffer, 0, len(buffer)):
            if number != _MODEL_GRAPH or wire != _LENGTH_DELIMITED:
                model += buffer[field_start:end]
                continue
            graph = bytearray()
            for g_number, g_wire, g_field_start, g_start, g_end in _fields(buffer, start, end):
                tensor = (
                    _external_tensor(buffer, g_start, g_end, data, source.parent)
                    if g_number == _GRAPH_INITIALIZER and g_wire == _LENGTH_DELIMITED
                    else None
                )
                graph += buffer[g_field_start:g_end] if tensor is None else _message(_GRAPH_INITIALIZER, tensor)
            model += _message(_MODEL_GRAPH, bytes(graph))
    path = destination / "model.onnx"
    path.write_bytes(model)
    return path
