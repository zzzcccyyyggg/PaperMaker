"""Install the two offline Argos models and their CPU runtime for this reader."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from urllib.request import Request, urlopen
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1] / '.runtime' / 'translation'
PACKAGES = {
    'en_zh': '433e7c4f034d87fbe2353161e05f18646d7999452f801a4e1f0378522b9850ab',
    'zh_en': '62e7af5a3a48b530e47b7b3e5c78c2de79073ecd815750d2bf3ab35b4a67da2d',
}
FILES = ['metadata.json', 'README.md', 'sentencepiece.model', 'model/config.json',
         'model/model.bin', 'model/shared_vocabulary.json']

def install(root, archives=None):
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    venv = root / 'venv'
    if not (venv / 'bin/python').exists():
        subprocess.run([sys.executable, '-m', 'venv', str(venv)], check=True)
    subprocess.run([str(venv / 'bin/python'), '-m', 'pip', 'install', '--only-binary=:all:',
                    'ctranslate2==4.6.1', 'sentencepiece==0.2.1'], check=True)
    for pair, digest in PACKAGES.items():
        target = root / pair
        if all((target / name).is_file() for name in FILES):
            continue
        with tempfile.TemporaryDirectory(dir=root) as temp:
            temp = Path(temp)
            archive = archives / (pair + '.zip') if archives else temp / 'model.zip'
            prefix = 'translate-' + pair + '-1_9'
            if not archives:
                req = Request('https://argos-net.com/v1/' + prefix + '.argosmodel',
                              headers={'User-Agent': 'paper-mobile-reader', 'Range': 'bytes=0-'})
                with urlopen(req, timeout=120) as reply, archive.open('wb') as dest:
                    shutil.copyfileobj(reply, dest)
            with archive.open('rb') as f:
                if hashlib.file_digest(f, 'sha256').hexdigest() != digest:
                    raise ValueError('Unexpected model checksum for ' + pair)
            with ZipFile(archive) as z:
                for name in FILES:
                    out = temp / 'unpacked' / name
                    out.parent.mkdir(parents=True, exist_ok=True)
                    with z.open(prefix + '/' + name) as src, out.open('wb') as dest:
                        shutil.copyfileobj(src, dest)
            os.rename(temp / 'unpacked', target)

if __name__ == '__main__':
    install(ROOT)
