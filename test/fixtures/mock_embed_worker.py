#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""测试用 mock Embedding worker（无模型、无依赖）。

按 FEIYU_MOCK_MODE 模拟异常：crash / timeout / baddim / badnorm / empty。
向量由字符 n-gram 哈希生成并 L2 归一化 —— 字面相近的文本向量相近，
足以在离线测试里验证"并行召回/融合/去重/删除"等行为。
"""
import hashlib
import json
import os
import sys
import time

DIM = 1024
MODE = os.environ.get("FEIYU_MOCK_MODE", "ok")
CALLS = {"n": 0}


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
        CALLS["n"] += 1
        if MODE == "crash" and CALLS["n"] > 2:
            os._exit(3)
        if MODE == "timeout" and op in ("embed", "embed_batch"):
            time.sleep(30)
        if op == "health":
            out = {"ok": True, "result": {"ready": True, "load_ms": 5, "pid": os.getpid(), "uptime_s": 0}}
        elif op == "info":
            out = {"ok": True, "result": {"provider": "CPUExecutionProvider", "threads": 2, "dim": DIM,
                                          "max_tokens": 8192, "inputs": ["input_ids"], "outputs": ["last_hidden_state"],
                                          "model_file": "mock.onnx", "model_sha256_16": "mock000000000000",
                                          "load_ms": 5, "pooling": "cls+l2"}}
        elif op in ("embed", "embed_batch"):
            texts = req.get("texts") or []
            if MODE == "empty":
                texts = []
            vectors = [vector(t) for t in texts]
            if MODE == "baddim":
                vectors = [[0.1] * 8 for _ in texts]
            if MODE == "badnorm":
                vectors = [[0.0 if i else 5.0 for i in range(DIM)] for _ in texts]
            out = {"ok": True, "result": {"vectors": vectors, "dim": DIM, "n": len(vectors),
                                          "tokens": sum(len(t) for t in texts), "elapsed_ms": 1.0, "per_text_ms": 1.0,
                                          "norm_min": 1.0, "norm_max": 1.0}}
        elif op == "stats":
            out = {"ok": True, "result": dict(CALLS)}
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
