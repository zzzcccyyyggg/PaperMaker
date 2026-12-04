"""Line-delimited requests from the authenticated reader, translated on this host."""
import json
from pathlib import Path
import re
import sys

import ctranslate2
import sentencepiece

ROOT = Path(sys.argv[1])
MODELS = {}
SLOT = re.compile(r'⟦([1-9][0-9]*)⟧')

def model(pair):
    if pair not in MODELS:
        folder = ROOT / pair
        MODELS[pair] = (
            sentencepiece.SentencePieceProcessor(model_file=str(folder / 'sentencepiece.model')),
            ctranslate2.Translator(str(folder / 'model'), device='cpu', compute_type='int8',
                                   inter_threads=1, intra_threads=4),
        )
    return MODELS[pair]

def run_texts(texts, pair):
    tokenizer, engine = model(pair)
    # Long sentences are split explicitly to avoid silently truncating the source.
    batches, owners = [], []
    result = [[] for _ in texts]
    for i, text in enumerate(texts):
        pieces = tokenizer.encode(text, out_type=str)
        for j in range(0, len(pieces), 180):
            batches.append(pieces[j:j + 180])
            owners.append(i)
    if batches:
        translations = engine.translate_batch(batches, beam_size=3, max_batch_size=16,
                                              max_decoding_length=400, replace_unknowns=True)
        for owner, output in zip(owners, translations):
            result[owner].append(''.join(output.hypotheses[0]).replace('▁', ' ').strip())
    return [('' if pair == 'en_zh' else ' ').join(parts) for parts in result]

def translate(texts, pair):
    prefix = '92751'
    while any(prefix in t for t in texts):
        prefix += '8'
    def tag(match):
        return ' ' + prefix + match[1].zfill(3) + ' '
    marked = [SLOT.sub(tag, t) for t in texts]
    results = run_texts(marked, pair)
    for i, text in enumerate(texts):
        markers = SLOT.findall(text)
        if not markers:
            continue
        lookup = {prefix + m.zfill(3): '⟦' + m + '⟧' for m in markers}
        restored = re.sub('|'.join(map(re.escape, lookup)), lambda m: lookup[m[0]], results[i])
        if SLOT.findall(restored) == markers:
            results[i] = restored
            continue
        # Some translations spell out numbers or move a formatting boundary.
        # Translate the intervening prose separately and keep every TeX object in place.
        spans = re.split(r'(⟦[1-9][0-9]*⟧)', text)
        ids = [j for j, s in enumerate(spans) if not SLOT.fullmatch(s) and re.search(r'[^\W_]', s)]
        parts = run_texts([spans[j] for j in ids], pair) if ids else []
        for j, part in zip(ids, parts):
            old = spans[j]
            spans[j] = (' ' if old[:1].isspace() else '') + part + (' ' if old[-1:].isspace() else '')
        results[i] = ''.join(spans)
    return results

for line in sys.stdin:
    try:
        req = json.loads(line)
        pair = req['from'] + '_' + req['to']
        if pair not in ('en_zh', 'zh_en'):
            raise ValueError('unsupported pair')
        out = translate(req['texts'], pair)
        if any(not item.strip() for item in out):
            raise ValueError('empty translation')
        print(json.dumps({'texts': out}, ensure_ascii=False), flush=True)
    except Exception as error:
        print(json.dumps({'error': '本机翻译暂时不可用。', 'type': type(error).__name__}), flush=True)
