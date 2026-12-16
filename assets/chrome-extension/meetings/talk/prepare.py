"""Prepare an unpacked Bridge test build. Downloads exact runtime archives, not model weights."""
from hashlib import sha256
from pathlib import Path
from urllib.request import urlopen
from io import BytesIO
from os import environ
import tarfile

out = Path(__file__).resolve().parents[2] / 'vendor' / 'kokoro'
out.mkdir(parents=True, exist_ok=True)

def archive(name, version, digest):
    url = f'https://registry.npmjs.org/{name}/-/{name}-{version}.tgz'
    cached = environ.get('BRIDGE_PACKAGE_CACHE')
    if cached:
        data = (Path(cached) / f'{name}-{version}.tgz').read_bytes()
    else:
        with urlopen(url, timeout=90) as response:
            data = response.read(40 * 1024 * 1024 + 1)
    if sha256(data).hexdigest() != digest:
        raise ValueError(f'Runtime checksum mismatch: {name}')
    return tarfile.open(fileobj=BytesIO(data), mode='r:gz')

def member(tar, name):
    with tar.extractfile('package/' + name) as f:
        return f.read()

def once(text, old, new):
    if text.count(old) != 1:
        raise ValueError('Unexpected upstream bundle layout')
    return text.replace(old, new, 1)

with archive('kokoro-js', '1.2.1', '1f0d0383ef0349af0bd9440d81dc12abbea3a5392eb645283eda876f537f5860') as lib:
    code = member(lib, 'dist/kokoro.web.js').decode()
    code = once(code, 'const Mf={set wasmPaths', 'const Mf={transformers:Wg,set wasmPaths')
    code = once(code, 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/${e}.bin', '${new URL(`./${e}.bin`,import.meta.url).href}')
    (out / 'kokoro.web.js').write_text(code)
    (out / 'bf_emma.bin').write_bytes(member(lib, 'voices/bf_emma.bin'))
    (out / 'LICENSE-kokoro.txt').write_bytes(member(lib, 'LICENSE'))
with archive('onnxruntime-web', '1.22.0-dev.20250409-89f8206ba4', '9758fa28ba1acc1b5c9ffef8d60c97b56fd2105a9476a690ed4db16a5588ae10') as ort:
    for name in ('ort-wasm-simd-threaded.jsep.wasm', 'ort-wasm-simd-threaded.jsep.mjs'):
        (out / name).write_bytes(member(ort, 'dist/' + name))
    if 'package/LICENSE' in ort.getnames():
        (out / 'LICENSE-onnxruntime.txt').write_bytes(member(ort, 'LICENSE'))
