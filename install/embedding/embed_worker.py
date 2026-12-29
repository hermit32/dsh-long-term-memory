#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
dsh-memory-feiyu · 本地 Embedding Worker（BGE-M3 ONNX INT8）
=========================================================

设计约束（与 2B-1 任务书一致）：
- 只走 stdio，一行一条 JSON，不监听任何端口；
- CPUExecutionProvider，不安装/不启用 GPU 依赖；
- 模型只加载一次，会话复用；
- 只从本地目录加载（不联网、不自动下载、无遥测）；
- 日志/响应里不出现输入正文，只给计数、耗时、维度与哈希；
- 输出 last_hidden_state → CLS pooling → L2 归一化（BGE-M3 dense 的正确取法）。

协议（stdin/stdout，UTF-8，每行一个 JSON）：
  请求  {"id":1,"op":"health"}
        {"id":2,"op":"info"}
        {"id":3,"op":"embed","texts":["..."]}
        {"id":4,"op":"embed_batch","texts":["..."],"batch_size":8}
        {"id":5,"op":"stats"}
        {"id":6,"op":"set_threads","threads":4}
        {"id":7,"op":"shutdown"}
  响应  {"id":1,"ok":true,"result":{...}}
        {"id":1,"ok":false,"error":{"code":"...","message":"..."}}

超时由调用方负责（本进程单条处理同步执行）。
"""

import json
import os
import sys
import time
import hashlib
import traceback

import numpy as np

_THIS_DIR = os.path.dirname(os.path.abspath(__file__))
_MODEL_CANDIDATES = [
    # 安装后的路径：<plugin>/runtime/embedding/worker/embed_worker.py
    os.path.abspath(os.path.join(_THIS_DIR, "..", "..", "..", "models", "embedding", "bge-m3-onnx-int8")),
    # 直接在仓库源码目录运行 worker 时的路径：<plugin>/install/embedding/embed_worker.py
    os.path.abspath(os.path.join(_THIS_DIR, "..", "..", "models", "embedding", "bge-m3-onnx-int8")),
]
_DEFAULT_MODEL_DIR = next((p for p in _MODEL_CANDIDATES if os.path.isdir(p)), _MODEL_CANDIDATES[0])
MODEL_DIR = os.environ.get("FEIYU_EMBED_MODEL_DIR") or _DEFAULT_MODEL_DIR
MODEL_FILE = os.path.join(MODEL_DIR, "model_int8.onnx")
TOKENIZER_FILE = os.path.join(MODEL_DIR, "tokenizer.json")
DIM_EXPECTED = 1024
MAX_SEQ_LEN = int(os.environ.get("FEIYU_EMBED_MAX_TOKENS", "8192"))
DEFAULT_THREADS = int(os.environ.get("FEIYU_EMBED_THREADS", "4"))


def _log(msg):
    """只写 stderr，且只写元信息；不写正文。"""
    try:
        sys.stderr.write(f"[embed-worker] {msg}\n")
        sys.stderr.flush()
    except Exception:
        pass


class Embedder:
    def __init__(self, threads=DEFAULT_THREADS):
        import onnxruntime as ort
        from tokenizers import Tokenizer

        if not os.path.isfile(MODEL_FILE):
            raise FileNotFoundError("模型文件缺失")
        if not os.path.isfile(TOKENIZER_FILE):
            raise FileNotFoundError("tokenizer 缺失")

        self.threads = max(1, int(threads))
        so = ort.SessionOptions()
        so.intra_op_num_threads = self.threads
        so.inter_op_num_threads = 1
        so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        so.log_severity_level = 3
        # 只用本地文件，不联网
        so.add_session_config_entry("session.use_env_allocators", "0")

        self.sess = ort.InferenceSession(MODEL_FILE, so, providers=["CPUExecutionProvider"])
        self.input_names = [i.name for i in self.sess.get_inputs()]
        self.output_names = [o.name for o in self.sess.get_outputs()]
        self.tokenizer = Tokenizer.from_file(TOKENIZER_FILE)
        self.tokenizer.enable_truncation(max_length=MAX_SEQ_LEN)
        self.tokenizer.enable_padding(pad_id=1, pad_token="<pad>")

        out_shape = self.sess.get_outputs()[0].shape
        self.out_dim = out_shape[-1] if isinstance(out_shape[-1], int) else None
        self.load_elapsed_ms = None

    # ---------- 编码与池化 ----------
    def _encode(self, texts):
        encs = self.tokenizer.encode_batch(list(texts))
        ids = np.array([e.ids for e in encs], dtype=np.int64)
        mask = np.array([e.attention_mask for e in encs], dtype=np.int64)
        return ids, mask

    def embed(self, texts, batch_size=1):
        """返回 (vectors, meta)。vectors: float32 [n,1024]，已 L2 归一化。"""
        texts = [str(t) if t is not None else "" for t in texts]
        if not texts:
            return np.zeros((0, DIM_EXPECTED), dtype=np.float32), {"n": 0}
        chunks = []
        bs = max(1, int(batch_size))
        total_tokens = 0
        for i in range(0, len(texts), bs):
            part = texts[i:i + bs]
            ids, mask = self._encode(part)
            total_tokens += int(mask.sum())
            feed = {"input_ids": ids, "attention_mask": mask}
            outs = self.sess.run(self.output_names, {k: v for k, v in feed.items() if k in self.input_names})
            hidden = outs[0]
            # BGE-M3 dense = CLS（第 0 个 token）+ L2 归一化；模型只输出 token 级 hidden，
            # 没有 sentence_embedding 输出，因此这里做一次 CLS pooling，不存在"重复池化"。
            cls = hidden[:, 0, :]
            vec = np.asarray(cls, dtype=np.float32)
            norm = np.linalg.norm(vec, axis=1, keepdims=True)
            norm[norm == 0] = 1.0
            chunks.append(vec / norm)
        vectors = np.concatenate(chunks, axis=0) if chunks else np.zeros((0, DIM_EXPECTED), dtype=np.float32)
        meta = {
            "n": len(texts),
            "dim": int(vectors.shape[1]),
            "tokens": total_tokens,
            "batch_size": bs,
            "norm_min": float(np.min(np.linalg.norm(vectors, axis=1))) if len(vectors) else 0.0,
            "norm_max": float(np.max(np.linalg.norm(vectors, axis=1))) if len(vectors) else 0.0,
            "finite": bool(np.isfinite(vectors).all()) if len(vectors) else True,
        }
        return vectors, meta

    def validate(self, vectors, meta):
        if vectors.shape[1] != DIM_EXPECTED:
            raise ValueError(f"维度不符：{vectors.shape[1]} != {DIM_EXPECTED}")
        if not meta["finite"]:
            raise ValueError("向量包含 NaN/Inf")
        if len(vectors):
            norms = np.linalg.norm(vectors, axis=1)
            if np.any(norms < 0.5) or np.any(norms > 1.5):
                raise ValueError("向量未正确归一化")
            if np.any(np.abs(vectors).sum(axis=1) < 1e-6):
                raise ValueError("向量全零")


class Worker:
    def __init__(self):
        self.embedder = None
        self.load_ms = None
        self.stats = {"embed_calls": 0, "texts": 0, "tokens": 0, "errors": 0}
        self.started_at = time.time()

    def ensure(self):
        if self.embedder is None:
            t0 = time.perf_counter()
            self.embedder = Embedder(DEFAULT_THREADS)
            self.load_ms = (time.perf_counter() - t0) * 1000.0
            self.embedder.load_elapsed_ms = self.load_ms
            _log(f"model loaded in {self.load_ms:.0f} ms, threads={DEFAULT_THREADS}")
        return self.embedder

    def handle(self, req):
        op = str(req.get("op") or "")
        rid = req.get("id")
        if op == "health":
            return {"ok": True, "result": {"ready": self.embedder is not None, "load_ms": self.load_ms, "pid": os.getpid(), "uptime_s": round(time.time() - self.started_at, 1)}}
        if op == "info":
            emb = self.ensure()
            model_sha = _file_sha256_prefix(MODEL_FILE, 16)
            return {"ok": True, "result": {
                "provider": "CPUExecutionProvider",
                "threads": emb.threads,
                "dim": DIM_EXPECTED,
                "max_tokens": MAX_SEQ_LEN,
                "inputs": emb.input_names,
                "outputs": emb.output_names,
                "model_file": os.path.basename(MODEL_FILE),
                "model_sha256_16": model_sha,
                "load_ms": self.load_ms,
                "pooling": "cls+l2",
            }}
        if op == "set_threads":
            threads = int(req.get("threads") or DEFAULT_THREADS)
            self.embedder = None
            t0 = time.perf_counter()
            self.embedder = Embedder(threads)
            self.load_ms = (time.perf_counter() - t0) * 1000.0
            return {"ok": True, "result": {"threads": threads, "load_ms": self.load_ms}}
        if op in ("embed", "embed_batch"):
            emb = self.ensure()
            texts = req.get("texts") or []
            if op == "embed" and isinstance(req.get("text"), str):
                texts = [req["text"]]
            bs = int(req.get("batch_size") or (len(texts) if op == "embed_batch" else 1))
            t0 = time.perf_counter()
            vectors, meta = emb.embed(texts, batch_size=bs)
            elapsed = (time.perf_counter() - t0) * 1000.0
            emb.validate(vectors, meta)
            self.stats["embed_calls"] += 1
            self.stats["texts"] += meta["n"]
            self.stats["tokens"] += meta["tokens"]
            # 只返回向量；不返回正文
            return {"ok": True, "result": {
                "vectors": vectors.tolist(),
                "dim": meta["dim"],
                "n": meta["n"],
                "tokens": meta["tokens"],
                "elapsed_ms": round(elapsed, 3),
                "per_text_ms": round(elapsed / max(1, meta["n"]), 3),
                "norm_min": round(meta["norm_min"], 6),
                "norm_max": round(meta["norm_max"], 6),
            }}
        if op == "stats":
            return {"ok": True, "result": dict(self.stats, load_ms=self.load_ms, threads=(self.embedder.threads if self.embedder else None))}
        if op == "shutdown":
            return {"ok": True, "result": {"bye": True}, "_exit": True}
        return {"ok": False, "error": {"code": "UNKNOWN_OP", "message": f"unknown op {op!r}"}}


def _file_sha256_prefix(path, nbytes):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:nbytes]


def main():
    worker = Worker()
    # 启动即加载，便于调用方做"冷启动"计时；失败也继续服务（health 会返回 ready=false）
    try:
        worker.ensure()
    except Exception as exc:  # noqa: BLE001
        _log(f"warm load failed: {type(exc).__name__}: {exc}")
    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            resp = worker.handle(req)
            if resp.pop("_exit", False):
                sys.stdout.write(json.dumps({"id": rid, **resp}, ensure_ascii=False) + "\n")
                sys.stdout.flush()
                break
        except Exception as exc:  # noqa: BLE001
            worker.stats["errors"] += 1
            _log(f"error: {type(exc).__name__}: {exc}")
            resp = {"ok": False, "error": {"code": type(exc).__name__, "message": str(exc)[:200]}}
            if os.environ.get("FEIYU_EMBED_DEBUG") == "1":
                resp["error"]["trace"] = traceback.format_exc()[-600:]
        out = {"id": rid}
        out.update(resp)
        sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    _log("exit")


if __name__ == "__main__":
    main()
