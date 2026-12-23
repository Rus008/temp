"""Веб-сервер страницы «Уровни $»: python server.py  →  http://localhost:8000"""
import datetime as dt
import gzip
import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

import engine
import markets
import live
import venues
import derivatives
import orderbook

STATIC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "static")
FILES = {"/": ("index.html", "text/html"), "/style.css": ("style.css", "text/css"),
         **{f"/{n}": (n, "text/javascript") for n in ("app.js", "draw.js", "liquidity.js", "heat.js", "watchlist.js", "live.js", "venues.js", "derivatives.js", "book_metrics.js", "orderbook.js")}}
SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "XRPUSDT", "DOGEUSDT"]
loader = None


class LimitedServer(ThreadingHTTPServer):
    """Ограничиваем число одновременных обработчиков; это не замена авторизации."""
    daemon_threads = True
    def __init__(self, address, handler, max_requests=32):
        self._request_slots = threading.BoundedSemaphore(max_requests)
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        if not self._request_slots.acquire(blocking=False):
            try: request.sendall(b'HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
            except OSError: pass
            self.shutdown_request(request)
            return
        request.settimeout(20)
        try: super().process_request(request, client_address)
        except BaseException:
            self._request_slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try: super().process_request_thread(request, client_address)
        finally: self._request_slots.release()


class Handler(BaseHTTPRequestHandler):
    def send(self, status, body, mime="application/json"):
        if isinstance(body, (dict, list)):
            body = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode()
        if len(body) > 2000 and "gzip" in self.headers.get("Accept-Encoding", ""):
            body, encoded = gzip.compress(body, 5), True
        else:
            encoded = False
        self.send_response(status)
        self.send_header("Content-Type", f"{mime}; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if encoded:
            self.send_header("Content-Encoding", "gzip")
        try:
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass                # браузер закрыл вкладку, не дождавшись ответа

    def handle_api(self, work):
        try:
            self.send(200, work())
        except ValueError as err:
            self.send(400, {"error": str(err)})
        except Exception as err:
            print("ошибка запроса:", repr(err), flush=True)
            self.send(500, {"error": "Не получилось получить данные, попробуйте ещё раз"})

    def do_GET(self):
        url = urlparse(self.path)
        if url.path in FILES:
            name, mime = FILES[url.path]
            with open(os.path.join(STATIC, name), "rb") as f:
                return self.send(200, f.read(), mime)
        if url.path == "/api/config":
            return self.send(200, {
                "sources": [{"id": k, "name": v[0]} for k, v in engine.SOURCES.items()],
                "symbols": SYMBOLS, "latest": str(engine.latest_day()), "completeTo": engine.complete_to(),
            })
        if url.path == "/api/orderbook":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            return self.handle_api(lambda: orderbook.snapshot(q.get("symbol", "BTCUSDT"), q.get("source", "okx_fut")))
        if url.path == "/api/oi-history":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            return self.handle_api(lambda: derivatives.oi_history(q.get("symbol", "BTCUSDT"), q.get("source", "bitget"), int(q.get("tf", 15))))
        if url.path == "/api/liquidations":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            return self.handle_api(lambda: derivatives.liquidations(q.get("symbol", "BTCUSDT"), q.get("source", "bitget")))
        if url.path == "/api/venues":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            return self.handle_api(lambda: venues.get_venues(q.get("symbol", "BTCUSDT")))
        if url.path == "/api/markets":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            return self.handle_api(lambda: markets.markets(q.get("exchange", "binance"), q.get("market", "spot")))
        if url.path == "/api/live-candles":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            return self.handle_api(lambda: live.candles(q.get("symbol", "BTCUSDT"), int(q.get("tf", 15)), int(q.get("from", 0)), q.get("src", "binance_spot")))
        if url.path == "/api/candles":
            q = {k: v[0] for k, v in parse_qs(url.query).items()}
            return self.handle_api(lambda: engine.candles(q.get("src", "binance_fut"), q.get("symbol", "BTCUSDT"), int(q.get("tf", 15))))
        self.send(404, {"error": "не найдено"})

    def do_POST(self):
        path = urlparse(self.path).path
        if path not in ("/api/profile", "/api/sweep"):
            return self.send(404, {"error": "не найдено"})
        length = int(self.headers.get("Content-Length", 0))
        if not 0 < length < 10_000:
            return self.send(400, {"error": "пустой запрос"})
        body = self.rfile.read(length)

        def work():
            q = json.loads(body)
            span = (q["symbol"], q["sources"])
            times = (int(q["from"]), int(q["to"]))
            extra = {"big": int(q.get("big", 1_000_000)), "raw": bool(q.get("raw"))}
            if path == "/api/sweep":
                return engine.sweep(loader, *span, q["chartSrc"], *times, float(q["level"]), q["side"], **extra)
            return engine.profile(loader, *span, *times, q.get("rowMode", "count"), float(q.get("rowValue", 40)),
                                  float(q.get("va", 70)), only_big=bool(q.get("onlyBig")), **extra)
        self.handle_api(work)

    def log_message(self, *args):
        pass


def preload(days):
    """Заранее готовим BTCUSDT за последние дни, чтобы страница открывалась быстро."""
    try:
        for tf_src in ("binance_fut", "binance_spot"):
            engine.candles(tf_src, "BTCUSDT", 15)
        meta = engine.symbol_meta("BTCUSDT")
        for back in range(days):
            day = engine.latest_day() - dt.timedelta(days=back)
            for src in engine.SOURCES:
                if src.startswith(("gate_", "bitget_", "kraken_", "coinbase_", "mexc_")): continue
                # у OKX сутки сдвинуты на 8 часов: для полного дня UTC нужен и следующий архив
                for d in ([day, day + dt.timedelta(days=1)] if src.startswith("okx") else [day]):
                    if d <= engine.latest_day():
                        loader.ensure(src, "BTCUSDT", str(d), meta)
    except Exception as err:
        print("предзагрузка не удалась:", repr(err), flush=True)


if __name__ == "__main__":
    loader = engine.Loader()
    port = int(os.environ.get("PORT", 8000))
    server = LimitedServer((os.environ.get("HOST", "127.0.0.1"), port), Handler)
    threading.Thread(target=preload, args=(int(os.environ.get("PRELOAD_DAYS", 3)),), daemon=True).start()
    print(f"Уровни $: http://localhost:{port}", flush=True)
    server.serve_forever()
