"""记忆库嵌入服务：本地起一个只监听 127.0.0.1 的小服务，把文字变成向量。

用法（由插件自动拉起，也可手动）：
  python embed_server.py --model /models/Qwen3-Embedding-0.6B [--port 0] [--idle-minutes 15]

协议：
  GET  /health            -> {"ok":true,"model":"...","device":"cuda","dim":1024}
  POST /embed {"texts":[...]} -> {"vectors":[[...]],"dim":1024}

2026-12-07：每个请求处理完就断开连接（HTTP/1.0），线程随之退出；编码加锁串行；
torch 线程数封顶 4；空闲超过 --idle-minutes 自动退出，把 1.7G 内存还回去。
"""
import argparse
import hmac
import json
import os
import secrets
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
import torch
from sentence_transformers import SentenceTransformer

MODEL = None
MODEL_NAME = ""
DEVICE = "cpu"
DIM = 1024
ENCODE_LOCK = threading.Lock()
LAST_ACTIVITY = time.time()
# 每次启动随机生成，只告诉启动它的那个进程。本机其他程序（或被诱导的浏览器请求）
# 没有这个值就碰不到模型，避免白烧 CPU/GPU 或把语料送去计算。
TOKEN = secrets.token_urlsafe(32)
MAX_TEXT_CHARS = 8000
MAX_TEXTS = 256


def _authorized(header_value):
    if not isinstance(header_value, str) or not header_value:
        return False
    # 常数时间比较，避免按位试探。
    return hmac.compare_digest(header_value, f"Bearer {TOKEN}")


class Handler(BaseHTTPRequestHandler):
    # 不用 keep-alive：一次请求一条连接，处理完线程就结束，避免线程越攒越多。
    protocol_version = "HTTP/1.0"

    def _send(self, code, payload):
        global LAST_ACTIVITY
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(body)
        # 只有真正服务过一次请求才算「活跃」，未鉴权的探测不该续命。
        LAST_ACTIVITY = time.time()

    def log_message(self, *args):
        pass

    def _host_ok(self):
        # 防 DNS rebinding：只接受回环 Host。
        host = (self.headers.get("Host") or "").strip().lower()
        return host.startswith("127.0.0.1:") or host.startswith("localhost:")

    def do_GET(self):
        if not self._host_ok():
            self._send(403, {"ok": False, "error": "forbidden"})
            return
        if not _authorized(self.headers.get("Authorization")):
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        if self.path.startswith("/health"):
            self._send(200, {"ok": True, "model": MODEL_NAME, "device": DEVICE, "dim": DIM})
            return
        self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if not self._host_ok():
            self._send(403, {"ok": False, "error": "forbidden"})
            return
        if not _authorized(self.headers.get("Authorization")):
            self._send(401, {"ok": False, "error": "unauthorized"})
            return
        if not self.path.startswith("/embed"):
            self._send(404, {"ok": False, "error": "not found"})
            return
        try:
            if (self.headers.get("Content-Type") or "").split(";")[0].strip().lower() != "application/json":
                raise ValueError("content type must be application/json")
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 8 * 1024 * 1024:
                raise ValueError("bad content length")
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            texts = data.get("texts")
            if not isinstance(texts, list) or not texts or len(texts) > MAX_TEXTS:
                raise ValueError("texts must be 1..256 strings")
            texts = [str(text)[:MAX_TEXT_CHARS] for text in texts]
            # 模型编码串行执行：并发编码只会多烧 CPU，不会更快。
            with ENCODE_LOCK:
                vectors = MODEL.encode(texts, normalize_embeddings=True, batch_size=32, show_progress_bar=False)
            self._send(200, {"vectors": np.asarray(vectors, dtype=np.float32).round(6).tolist(), "dim": int(vectors.shape[1])})
        except Exception as error:  # noqa: BLE001
            self._send(500, {"ok": False, "error": str(error)[:300]})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 16


def watchdog(idle_minutes):
    if idle_minutes <= 0:
        return
    while True:
        time.sleep(30)
        if time.time() - LAST_ACTIVITY > idle_minutes * 60:
            print("IDLE_EXIT", flush=True)
            os._exit(0)


def main():
    global MODEL, MODEL_NAME, DEVICE, DIM, LAST_ACTIVITY
    parser = argparse.ArgumentParser()
    parser.add_argument("--model", required=True)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--idle-minutes", type=int, default=15)
    args = parser.parse_args()

    cpu_count = os.cpu_count() or 4
    threads = max(1, min(4, cpu_count))
    torch.set_num_threads(threads)

    DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
    MODEL_NAME = os.path.basename(args.model.rstrip("/\\"))
    MODEL = SentenceTransformer(args.model, device=DEVICE)
    DIM = int(MODEL.get_sentence_embedding_dimension())

    server = Server(("127.0.0.1", args.port), Handler)
    port = server.server_address[1]
    LAST_ACTIVITY = time.time()
    threading.Thread(target=watchdog, args=(args.idle_minutes,), daemon=True).start()
    print(f"READY {port} {DEVICE} {DIM} {TOKEN}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()