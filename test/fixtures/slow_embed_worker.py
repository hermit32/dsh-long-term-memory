#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""合成测试用慢 Embedding worker：批次 >= 8 时延迟，单条处理快。无网络、无模型。"""
import hashlib
import json
import os
import sys
import time

DIM = 1024
DELAY_BATCH = float(os.environ.get("FEIYU_SLOW_BATCH_MS", "400")) / 1000.0
DELAY_SINGLE = float(os.environ.get("FEIYU_SLOW_SINGLE_MS", "1")) / 1000.0


def vector(text):
    v = [0.0] * DIM
    for i in range(len(text)):
        for size in (1, 2, 3):
            gram = text[i:i + size]
            if not gram:
                continue
            h = int(hashlib.blake2b(gram.encode("utf-8"), digest_size=8).hexdigest(), 16)
            v[h % DIM] += 1.0
    norm = sum(x * x for x in v) ** 0.5 or 1.0
    return [x / norm for x in v]


def main():
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        req = json.loads(line)
        rid = req.get("id")
        op = req.get("op")
        if op == "health":
            out = {"ok": True, "result": {"ready": True, "load_ms": 5, "pid": os.getpid(), "uptime_s": 0}}
        elif op == "info":
            out = {"ok": True, "result": {"provider": "CPUExecutionProvider", "threads": 2, "dim": DIM,
                                          "max_tokens": 8192, "inputs": ["input_ids"], "outputs": ["last_hidden_state"],
                                          "model_file": "slow-mock.onnx", "model_sha256_16": "slowmock00000000",
                                          "load_ms": 5, "pooling": "cls+l2"}}
        elif op in ("embed", "embed_batch"):
            texts = req.get("texts") or []
            time.sleep(DELAY_BATCH if len(texts) >= 8 else DELAY_SINGLE)
            vectors = [vector(t) for t in texts]
            out = {"ok": True, "result": {"vectors": vectors, "dim": DIM, "n": len(vectors),
                                          "tokens": sum(len(t) for t in texts), "elapsed_ms": 1.0, "per_text_ms": 1.0,
                                          "norm_min": 1.0, "norm_max": 1.0}}
        elif op == "shutdown":
            sys.stdout.write(json.dumps({"id": rid, "ok": True, "result": {"bye": True}}) + "\n")
            sys.stdout.flush()
            return
        else:
            out = {"ok": False, "error": {"code": "UNKNOWN_OP", "message": op}}
        sys.stdout.write(json.dumps({"id": rid, **out}, ensure_ascii=False) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
