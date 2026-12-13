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
import json
import os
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
        LAST_ACTIVITY = time.time()

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send(200, {"ok": True, "model": MODEL_NAME, "device": DEVICE, "dim": DIM})
            return
        self._send(404, {"ok": False, "error": "not found"})

    def do_POST(self):
        if not self.path.startswith("/embed"):
            self._send(404, {"ok": False, "error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > 8 * 1024 * 1024:
                raise ValueError("bad content length")
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            texts = data.get("texts")
            if not isinstance(texts, list) or not texts or len(texts) > 256:
                raise ValueError("texts must be 1..256 strings")
            texts = [str(text)[:8000] for text in texts]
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
    print(f"READY {port} {DEVICE} {DIM}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()