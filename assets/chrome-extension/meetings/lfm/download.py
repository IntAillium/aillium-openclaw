"""Download one pinned model folder for the private Bridge WebGPU lab."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha1, sha256
from json import loads
from pathlib import Path
from sys import argv
from urllib.request import urlopen

bundles = loads(Path(__file__).with_name('bundles.json').read_text())
if len(argv) != 3 or argv[1] not in bundles:
    raise SystemExit('Usage: python download.py look|do folder')
kind, target = argv[1], Path(argv[2])
bundle = bundles[kind]

def check_and_write(item):
    path, meta = item
    dest = target / path
    dest.parent.mkdir(parents=True, exist_ok=True)
    url = f"https://huggingface.co/{bundle['repo']}/resolve/{bundle['revision']}/{path}"
    size, expected = meta['bytes'], meta['hash']
    def verify(source, out=None):
        h = sha256() if len(expected) == 64 else sha1(f'blob {size}\0'.encode())
        n = 0
        for chunk in iter(lambda: source.read(1024 * 1024), b''):
            n += len(chunk)
            if n > size:
                raise ValueError(f'Oversized file: {path}')
            h.update(chunk)
            if out:
                out.write(chunk)
        return n == size and h.hexdigest() == expected
    if dest.is_file():
        with dest.open('rb') as existing:
            if verify(existing):
                return
        raise ValueError(f'Existing file does not match: {dest}. Choose a fresh directory.')
    scratch = dest.with_suffix(dest.suffix + '.part')
    with scratch.open('xb') as out:
        try:
            with urlopen(url, timeout=120) as source:
                if not verify(source, out):
                    raise ValueError(f'Checksum did not match: {path}')
        except BaseException:
            scratch.unlink(missing_ok=True)
            raise
    scratch.rename(dest)
    print(f'Verified {path}', flush=True)

with ThreadPoolExecutor(max_workers=4) as pool:
    list(pool.map(check_and_write, bundle['files'].items()))
print(f'{kind.capitalize()} files are verified in {target}')
