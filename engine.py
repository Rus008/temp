"""Данные бирж: загрузка архивов сделок, сжатие в «минута × цена», расчёт долларового профиля."""
import datetime as dt
import hashlib
import heapq
import tempfile
import json
import math
import multiprocessing as mp
import os
import re
import shutil
import threading
import time
import urllib.error
import urllib.request
import zipfile
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor
from functools import lru_cache

import numpy as np
import pandas as pd

CACHE = os.environ.get("CACHE_DIR") or os.path.join(os.path.dirname(os.path.abspath(__file__)), ".cache")
UTC = dt.timezone.utc
DAY_MS = 86_400_000
CHUNK = 400_000                 # строк за один проход (бережём память)
LEVELS = (50_000, 100_000, 250_000, 500_000, 1_000_000, 2_000_000, 5_000_000)   # пороги «ударов», $
MAX_RANGE_DAYS = 31
SYMBOL_RE = re.compile(r"^[A-Z0-9]{2,20}(USDT)$")

# id: (название, сдвиг суток в архиве относительно UTC, часы)
SOURCES = {
    "binance_fut": ("Binance фьючерсы", 0),
    "binance_spot": ("Binance спот", 0),
    "bybit_fut": ("Bybit фьючерсы", 0),
    "bybit_spot": ("Bybit спот", 0),
    "okx_fut": ("OKX фьючерсы", 8),
    "okx_spot": ("OKX спот", 8),
    "gate_spot": ("Gate спот", 0),
    "gate_fut": ("Gate фьючерсы", 0),
    "bitget_spot": ("Bitget спот", 0),
    "bitget_fut": ("Bitget фьючерсы", 0),
    "kraken_spot": ("Kraken спот", 0),
    "coinbase_spot": ("Coinbase спот", 0),
    "mexc_spot": ("MEXC спот", 0),
    "mexc_fut": ("MEXC фьючерсы · недавние сделки", 0),
    "htx_spot": ("HTX спот", 8),
    "htx_fut": ("HTX фьючерсы", 8),
}
OKX_CTVAL_FALLBACK = {"BTC": 0.01, "ETH": 0.1, "SOL": 1.0, "XRP": 100.0, "DOGE": 1000.0}


def split_symbol(symbol):
    if not SYMBOL_RE.match(symbol):
        raise ValueError("Нужна пара к USDT, например BTCUSDT")
    return symbol[:-4], symbol[-4:]


def trades_url(src, symbol, day):
    base, quote = split_symbol(symbol)
    if src == "binance_fut":
        return f"https://data.binance.vision/data/futures/um/daily/aggTrades/{symbol}/{symbol}-aggTrades-{day}.zip"
    if src == "binance_fut_raw":     # несклеенные сделки: выходят позже сжатых
        return f"https://data.binance.vision/data/futures/um/daily/trades/{symbol}/{symbol}-trades-{day}.zip"
    if src == "binance_spot":
        return f"https://data.binance.vision/data/spot/daily/aggTrades/{symbol}/{symbol}-aggTrades-{day}.zip"
    if src == "bybit_fut":
        return f"https://public.bybit.com/trading/{symbol}/{symbol}{day}.csv.gz"
    if src == "bybit_spot":
        return f"https://public.bybit.com/spot/{symbol}/{symbol}_{day}.csv.gz"
    if src in ("htx_spot", "htx_fut"):
        inst = f"{base}-{quote}" + ("-PERP" if src == "htx_fut" else "")
        market = "futures" if src == "htx_fut" else "spot"
        return f"https://www.htx.com/data/historical_data/{market}/daily/trades/{inst}/{inst}-trades-{day}.zip"
    inst = f"{base}-{quote}" + ("-SWAP" if src == "okx_fut" else "")
    return f"https://static.okx.com/cdn/okex/traderecords/trades/daily/{day.replace('-', '')}/{inst}-trades-{day}.zip"


def download(url, path):
    """True — скачано, False — архива нет (ещё не опубликован или пара не торгуется)."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": "dollar-profile/1.0"})
    part = f"{path}.{threading.get_ident()}.part"       # у каждого потока свой временный файл
    try:
        with urllib.request.urlopen(request, timeout=120) as resp, open(part, "wb") as out:
            shutil.copyfileobj(resp, out, 1 << 20)
    except urllib.error.HTTPError as err:
        if err.code in (403, 404):
            return False
        raise
    os.replace(part, path)
    return True


def verify_htx_archive(url, path):
    """Проверка опубликованной биржей контрольной суммы перед обработкой архива."""
    request = urllib.request.Request(url + ".CHECKSUM", headers={"User-Agent": "dollar-profile/1.0"})
    with urllib.request.urlopen(request, timeout=30) as response:
        expected = response.read(1024).decode("ascii").split()[0].lower()
    if not re.fullmatch(r"[0-9a-f]{64}", expected):
        raise ValueError("Неизвестный формат контрольной суммы HTX")
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError("Контрольная сумма архива HTX не совпадает")


# ───────────── чтение сделок: цена, объём, время (мс), тейкер продавал? ─────────────
def read_trades(src, path):
    if src.startswith("binance"):
        # колонки: цена, количество, время, покупатель был мейкером (= тейкер продавал)
        columns = [1, 2, 4, 5] if src == "binance_fut_raw" else [1, 2, 5, 6]
        with zipfile.ZipFile(path) as z, z.open(z.namelist()[0]) as f:
            header = None if f.peek(1)[:1].isdigit() else 0
            for d in pd.read_csv(f, header=header, usecols=columns, chunksize=CHUNK):
                d.columns = ["p", "q", "t", "maker"]
                t = d.t.to_numpy(np.int64)
                if t[0] > 10**14:           # спот Binance с 2025 года пишет микросекунды
                    t = t // 1000
                yield d.p.to_numpy(float), d.q.to_numpy(float), t, d.maker.to_numpy(bool)
    elif src in ("htx_spot", "htx_fut"):
        with zipfile.ZipFile(path) as z, z.open(z.namelist()[0]) as f:
            for d in pd.read_csv(f, usecols=["px", "side", "size", "ts"], chunksize=CHUNK):
                if not d.side.isin(["buy", "sell"]).all() or (d.px <= 0).any() or (d["size"] <= 0).any():
                    raise ValueError("Неизвестный формат или сторона сделки HTX")
                t = d.ts.to_numpy(np.int64)
                if len(t) and np.max(t) > 10**14:
                    t = t // 1000
                yield d.px.to_numpy(float), d["size"].to_numpy(float), t, d.side.to_numpy() == "sell"
    elif src == "bybit_fut":
        for d in pd.read_csv(path, compression="gzip", usecols=["timestamp", "side", "size", "price"], chunksize=CHUNK):
            t = np.floor(d.timestamp.to_numpy(float) * 1000).astype(np.int64)
            yield d.price.to_numpy(float), d["size"].to_numpy(float), t, d.side.to_numpy() == "Sell"
    elif src == "bybit_spot":
        for d in pd.read_csv(path, compression="gzip", usecols=["timestamp", "price", "volume", "side"], chunksize=CHUNK):
            yield d.price.to_numpy(float), d.volume.to_numpy(float), d.timestamp.to_numpy(np.int64), d.side.to_numpy() == "sell"
    else:
        with zipfile.ZipFile(path) as z, z.open(z.namelist()[0]) as f:
            for d in pd.read_csv(f, usecols=["side", "price", "size", "created_time"], chunksize=CHUNK):
                yield d.price.to_numpy(float), d["size"].to_numpy(float), d.created_time.to_numpy(np.int64), d.side.to_numpy() == "sell"


def sorted_htx_futures(path):
    """Внешняя сортировка архивов HTX Futures: ограниченная память, временные отсортированные серии."""
    dtype = np.dtype([('t','<i8'),('p','<f8'),('q','<f8'),('s','u1')])
    with tempfile.TemporaryDirectory(prefix='profile-sort-') as folder:
        paths = []
        for price, qty, t, sell in read_trades('htx_fut', path):
            if not len(t): continue
            rows = np.empty(len(t), dtype=dtype)
            rows['t'], rows['p'], rows['q'], rows['s'] = t, price, qty, sell
            rows.sort(order='t', kind='stable')
            name = os.path.join(folder, str(len(paths))+'.npy')
            np.save(name, rows); paths.append(name)
        runs = [np.load(name, mmap_mode='r') for name in paths]
        offsets = [0]*len(runs)
        queue = [(int(run[0]['t']), i) for i,run in enumerate(runs) if len(run)]
        heapq.heapify(queue)
        while queue:
            _, i = heapq.heappop(queue)
            run = runs[i]; start = offsets[i]
            # Все строки не позднее следующей серии могут идти одним блоком.
            end = int(np.searchsorted(run['t'], queue[0][0], side='right')) if queue else len(run)
            end = min(end, start+CHUNK)
            part = run[start:end]; offsets[i] = end
            yield part['p'], part['q'], part['t'], part['s'].astype(bool)
            if end < len(run): heapq.heappush(queue, (int(run[end]['t']), i))


def whole_milliseconds(src, path):
    """Куски файла, в которых исполнения одной миллисекунды не разрываются на границе."""
    tail = None
    last = None
    source = sorted_htx_futures(path) if src == 'htx_fut' else read_trades(src, path)
    for chunk in source:
        if len(chunk[2]) == 0:
            continue
        times = chunk[2]
        if (last is not None and times[0] < last) or np.any(times[1:] < times[:-1]):
            raise ValueError("Время сделок архива не упорядочено; расчёт остановлен")
        last = times[-1]
        if tail is not None:
            chunk = [np.concatenate(pair) for pair in zip(tail, chunk)]
        t = chunk[2]
        keep = t != t[-1]
        if keep.any():
            yield [column[keep] for column in chunk]
        tail = [column[~keep] for column in chunk]
    if tail is not None:
        yield tail


def aggregate(src, raw_path, out_path, step, multiplier):
    """Сделки → суммы в $ по (минута, ценовая корзина, код). Код = размер удара × 2 + продажа."""
    if not math.isfinite(step) or step <= 0 or not math.isfinite(multiplier) or multiplier <= 0:
        raise ValueError("Неверный шаг цены или размер контракта")
    dtype = np.dtype([('m', '<i8'), ('p', '<i8'), ('k', 'u1')])
    keys, values = [], []
    for price, qty, t, sell in whole_milliseconds(src, raw_path):
        if (not np.isfinite(price).all() or not np.isfinite(qty).all() or
            np.any(price <= 0) or np.any(qty < 0) or np.any(t < 0)):
            raise ValueError("Некорректная сделка в архиве")
        bins = np.floor(price / step + 1e-6)
        if not np.isfinite(bins).all() or np.any(bins >= 2**63 - 2048):
            raise ValueError("Ценовая корзина вне допустимого диапазона")
        usd = price * qty * multiplier
        if not np.isfinite(usd).all(): raise ValueError("Некорректный оборот")
        _, inv = np.unique(t * 2 + sell, return_inverse=True)
        burst = np.bincount(inv, weights=usd)[inv]
        code = np.searchsorted(LEVELS, burst, side="right") * 2 + sell
        key = np.empty(len(t), dtype=dtype)
        key['m'], key['p'], key['k'] = t // 60_000, bins.astype(np.int64), code
        uniq, inv = np.unique(key, return_inverse=True)
        keys.append(uniq); values.append(np.bincount(inv, weights=usd))
    if keys:
        uniq, inv = np.unique(np.concatenate(keys), return_inverse=True)
        total = np.bincount(inv, weights=np.concatenate(values))
    else:
        uniq, total = np.empty(0, dtype=dtype), np.empty(0, dtype=np.float64)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    np.savez_compressed(out_path + ".part.npz", m=uniq['m'], p=uniq['p'], k=uniq['k'], u=total)
    os.replace(out_path + ".part.npz", out_path)


@lru_cache(maxsize=60)
def load_npz(path):
    with np.load(path) as z:
        return z["m"], z["p"], z["k"], z["u"]


# ───────────── свечи для графика (минутки Binance) ─────────────
_latest = [None, 0.0]


def latest_day():
    """Последние сутки UTC, за которые Binance уже выложил архив."""
    day, checked = _latest
    if day and time.time() - checked < 600:
        return day
    day = dt.datetime.now(UTC).date() - dt.timedelta(days=1)
    for _ in range(3):
        if klines_day("binance_fut", "BTCUSDT", str(day)) is not None:
            break
        day -= dt.timedelta(days=1)
    _latest[:] = [day, time.time()]
    return day


def complete_to():
    """Момент (мс UTC), до которого есть архивы у всех бирж: у OKX сутки кончаются в 16:00 UTC."""
    day = latest_day()
    return int(dt.datetime(day.year, day.month, day.day, 16, tzinfo=UTC).timestamp() * 1000)


def klines_day(src, symbol, day):
    path = os.path.join(CACHE, "klines", src, symbol, f"{day}.npy")
    if os.path.exists(path):
        return np.load(path)
    market = "futures/um" if src == "binance_fut" else "spot"
    url = f"https://data.binance.vision/data/{market}/daily/klines/{symbol}/1m/{symbol}-1m-{day}.zip"
    raw = f"{path}.{threading.get_ident()}.zip"
    if not download(url, raw):
        return None
    with zipfile.ZipFile(raw) as z, z.open(z.namelist()[0]) as f:
        header = None if f.peek(1)[:1].isdigit() else 0
        d = pd.read_csv(f, header=header, usecols=[0, 1, 2, 3, 4, 7, 10]).to_numpy(float)
    if d[0, 0] > 10**14:
        d[:, 0] //= 1000
    np.save(raw + ".npy", d)    # колонки: время, o, h, l, c, оборот $, покупки тейкеров $
    os.replace(raw + ".npy", path)
    os.remove(raw)
    return d


def metrics_day(symbol, day):
    """Открытый интерес фьючерсов Binance (в монетах) с шагом 5 минут."""
    path = os.path.join(CACHE, "metrics", symbol, f"{day}.npy")
    if os.path.exists(path):
        return np.load(path)
    url = f"https://data.binance.vision/data/futures/um/daily/metrics/{symbol}/{symbol}-metrics-{day}.zip"
    raw = f"{path}.{threading.get_ident()}.zip"
    if not download(url, raw):
        return None
    with zipfile.ZipFile(raw) as z, z.open(z.namelist()[0]) as f:
        d = pd.read_csv(f, usecols=["create_time", "sum_open_interest"]).dropna()
    t = pd.to_datetime(d.create_time).to_numpy().astype("datetime64[ms]").astype(np.int64)
    data = np.column_stack([t, d.sum_open_interest.to_numpy(float)])
    data = data[np.argsort(t)]
    np.save(raw + ".npy", data)
    os.replace(raw + ".npy", path)
    os.remove(raw)
    return data


def open_interest(symbol, days, ends):
    """Открытый интерес на конец каждой свечи (None — если данных нет)."""
    def one(day):
        try:
            return metrics_day(symbol, day)
        except Exception as err:            # без открытого интереса график всё равно нужен
            print(f"открытый интерес: {symbol} {day}: {err!r}", flush=True)
            return None
    with ThreadPoolExecutor(12) as pool:
        parts = [p for p in pool.map(one, days) if p is not None and len(p)]
    if not parts:
        return [None] * len(ends)
    data = np.concatenate(parts)
    index = np.searchsorted(data[:, 0], ends, side="right") - 1
    return [round(float(data[i, 1]), 3) if i >= 0 and end - data[i, 0] <= 1_800_000 else None
            for i, end in zip(index, ends)]


def candles(src, symbol, tf_minutes):
    split_symbol(symbol)
    if src in ("bybit_spot", "bybit_fut"):
        import bybit_candles
        days = {1: 3, 5: 14, 15: 45}.get(tf_minutes, 90)
        now = int(time.time() * 1000)
        return bybit_candles.candles(symbol, tf_minutes, now-days*DAY_MS, now, src)
    if src not in ("binance_fut", "binance_spot") or tf_minutes not in (1, 5, 15, 60, 240, 1440):
        raise ValueError("График строится по Binance: 1м, 5м, 15м, 1ч, 4ч или 1д")
    days = {1: 3, 5: 14, 15: 45}.get(tf_minutes, 90)
    end = latest_day()
    wanted = [str(end - dt.timedelta(days=i)) for i in range(days)][::-1]
    with ThreadPoolExecutor(12) as pool:
        parts = [p for p in pool.map(lambda day: klines_day(src, symbol, day), wanted) if p is not None]
    if not parts:
        raise ValueError(f"Нет свечей {symbol} в архиве {SOURCES[src][0]}")
    df = pd.DataFrame(np.concatenate(parts), columns=["t", "o", "h", "l", "c", "v", "b"])
    width = tf_minutes * 60_000
    g = df.groupby((df.t // width) * width, sort=True)
    out = g.agg(o=("o", "first"), h=("h", "max"), l=("l", "min"), c=("c", "last"), v=("v", "sum"), b=("b", "sum"))
    result = {"t": out.index.astype(np.int64).tolist()}
    for col in ("o", "h", "l", "c"):
        result[col] = out[col].tolist()
    for col in ("v", "b"):
        result[col] = out[col].round().astype(np.int64).tolist()
    result["oi"] = open_interest(symbol, wanted, out.index.to_numpy() + width)
    return result


# ───────────── параметры пары ─────────────
def _nice(x):
    """Ближайшее «круглое» число: 1, 2, 2.5 или 5 × 10^k."""
    exp = math.floor(math.log10(x))
    best = min((1, 2, 2.5, 5, 10), key=lambda m: abs(math.log(m) - math.log(x / 10**exp)))
    return best * 10**exp


_meta_lock = threading.Lock()


def symbol_meta(symbol):
    base, quote = split_symbol(symbol)
    path = os.path.join(CACHE, "meta2", f"{symbol}.json")
    with _meta_lock:
        if os.path.exists(path):
            with open(path) as f:
                cached = json.load(f)
            age = time.time() - cached.get('checkedAt', 0)
            if 0 <= age < (86400 if cached.get('ctval') else 900):
                return cached
        price = None
        for back in range(4):
            for src in ("binance_spot", "binance_fut"):
                d = klines_day(src, symbol, str(latest_day() - dt.timedelta(days=back)))
                if d is not None:
                    price = float(d[-1, 4])
                    break
            if price:
                break
        if not price:
            # Пары, которые есть на Bybit, не обязаны существовать на Binance.
            import bybit_candles
            now = int(time.time() * 1000)
            for src in ("bybit_spot", "bybit_fut"):
                try:
                    recent = bybit_candles.candles(symbol, 15, now-60*60_000, now, src)
                    price = recent["c"][-1]
                    if price > 0: break
                except Exception:
                    pass
        if not price or not math.isfinite(price):
            raise ValueError(f"Не найдена цена {symbol} в доступных источниках Binance и Bybit")
        ctval = None
        try:
            from derivatives import _request
            inst = f"{base}-{quote}-SWAP"
            payload = _request('https://www.okx.com/api/v5/public/instruments', {'instType':'SWAP','instId':inst})
            records = payload.get('data', [])
            if payload.get('code') != '0' or len(records) != 1:
                raise ValueError('OKX: нет параметров')
            row = records[0]
            if row.get('instId') != inst or row.get('ctType') != 'linear' or row.get('ctValCcy') != base or row.get('settleCcy') != 'USDT':
                raise ValueError('OKX: неподтверждённые единицы')
            ctval = float(row['ctVal']) * float(row['ctMult'])
            if not math.isfinite(ctval) or ctval <= 0: raise ValueError('OKX: неверный множитель')
        except Exception:
            ctval = None   # не подставляем неподтверждённое значение из таблицы
        meta = {"step": _nice(price * 2e-5), "ctval": ctval, "checkedAt": time.time()}
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            json.dump(meta, f)
        return meta


# ───────────── очередь загрузки ─────────────
class Loader:
    def __init__(self, workers=2):
        self.lock = threading.Lock()
        self.state = {}
        self.net = ThreadPoolExecutor(3)
        self.cpu = ProcessPoolExecutor(workers, mp_context=mp.get_context("spawn"))

    def ensure(self, src, symbol, day, meta):
        key = (src, symbol, day)
        filename = (f"{day}-{meta['step']:.17g}-{meta['ctval']:.17g}.npz" if src == "okx_fut"
                    else f"{day}-{meta['step']:g}.npz")
        path = os.path.join(CACHE, "trades4" if src == "okx_fut" else "trades3", src, symbol, filename)
        if os.path.exists(path):
            return "ready", path
        with self.lock:
            status, since = self.state.get(key, (None, 0))
            if status in ("queued", "download", "process"):
                return "pending", path
            if status == "missing" and time.time() - since < 900:
                return "missing", path
            if status == "error" and time.time() - since < 60:
                return "error", path
            self.state[key] = ("queued", time.time())
        self.net.submit(self._job, key, path, meta)
        return "pending", path

    def _set(self, key, status):
        with self.lock:
            self.state[key] = (status, time.time())

    def _job(self, key, path, meta):
        src, symbol, day = key
        raw = os.path.join(CACHE, "raw", f"{src}-{symbol}-{day}")
        try:
            self._set(key, "download")
            if not download(trades_url(src, symbol, day), raw):
                self._set(key, "missing")
                return
            multiplier = meta["ctval"] if src == "okx_fut" else 1.0
            if src in ("htx_spot", "htx_fut"):
                verify_htx_archive(trades_url(src, symbol, day), raw)
            if src == "htx_fut":
                import htx_archive
                multiplier = htx_archive.validate_futures_archive(raw, symbol, day)
            self._set(key, "process")
            self.cpu.submit(aggregate, src, raw, path, meta["step"], multiplier).result()
            self._set(key, "ready")
            print(f"готово: {src} {symbol} {day}", flush=True)
        except Exception as err:
            print(f"ошибка: {src} {symbol} {day}: {err!r}", flush=True)
            self._set(key, "error")
        finally:
            if os.path.exists(raw):
                os.remove(raw)


# ───────────── профиль ─────────────
def archive_days(src, t0, t1):
    """Даты архивов, чьи сутки пересекают [t0, t1), и окно каждого архива в UTC (мс)."""
    offset = SOURCES[src][1] * 3_600_000
    day = dt.datetime.fromtimestamp((t0 + offset) / 1000, UTC).date()
    last = dt.datetime.fromtimestamp((t1 - 1 + offset) / 1000, UTC).date()
    while day <= last:
        start = int(dt.datetime(day.year, day.month, day.day, tzinfo=UTC).timestamp() * 1000) - offset
        yield str(day), start, start + DAY_MS
        day += dt.timedelta(days=1)


def value_area(volume, percent):
    """POC и зона стоимости: от POC по одной строке, берём большую из соседних."""
    n, mid = len(volume), (len(volume) - 1) / 2
    poc = max(range(n), key=lambda i: (volume[i], -abs(i - mid)))
    target, total = volume[poc], sum(volume) * percent / 100
    lo = hi = poc
    while hi < n - 1 or lo > 0:
        above = volume[hi + 1] if hi < n - 1 else -1
        below = volume[lo - 1] if lo > 0 else -1
        up = above > below or (above == below and hi + 1 - poc <= poc - (lo - 1))
        candidate = above if up else below
        if target + candidate > total * 1.000000001:
            break
        target += candidate
        lo, hi = (lo, hi + 1) if up else (lo - 1, hi)
    return poc, lo, hi


def prepare(symbol, sources, t0, t1, big):
    split_symbol(symbol)
    sources = [s for s in SOURCES if s in sources]
    # Все хранилища сжаты в минутные корзины: включаем только минуты,
    # целиком находящиеся в запрошенном интервале и в прошлом.
    requested_t0, requested_t1 = t0, t1
    t0 = -(-t0 // 60_000) * 60_000
    t1 = min(t1, int(time.time() * 1000)) // 60_000 * 60_000
    if not sources or t1 <= t0:
        raise ValueError("Выберите биржу и диапазон минимум с одной завершённой минутой")
    if requested_t1 - requested_t0 > MAX_RANGE_DAYS * DAY_MS:
        raise ValueError(f"Пока не больше {MAX_RANGE_DAYS} дня за один диапазон")
    if big not in LEVELS:
        raise ValueError("Такого порога ударов нет")
    return sources, t0, t1, symbol_meta(symbol), LEVELS.index(big) + 1


def collect(loader, symbol, sources, t0, t1, meta, raw):
    """По каждой бирже: (корзина цены, код, $) за [t0, t1) и сведения о полноте данных.
    raw=True — для фьючерсов Binance брать несклеенные сделки там, где биржа их уже выложила."""
    m0, m1 = t0 // 60_000, -(-t1 // 60_000)
    info, chunks = [], []
    for src in sources:
        counts = {"ready": 0, "pending": 0, "missing": 0, "error": 0}
        covered, fallback, parts, ready_days = 0, [], [], set()
        if not src.startswith(("gate_", "bitget_", "kraken_", "coinbase_", "mexc_")) and not (src == "okx_fut" and not meta["ctval"]):
            for day, start, end in archive_days(src, t0, t1):
                status = None
                if raw and src == "binance_fut":
                    status, path = loader.ensure("binance_fut_raw", symbol, day, meta)
                    if status == "missing":
                        status = None
                        fallback.append(day)
                if status is None:
                    status, path = loader.ensure(src, symbol, day, meta)
                counts[status] += 1
                if status == "ready":
                    ready_days.add(day)
                    m, p, k, u = load_npz(path)
                    mask = (m >= m0) & (m < m1)
                    parts.append((p[mask], k[mask], u[mask]))
                    covered += max(0, min(end, t1) - max(start, t0))
        live_until = None
        if src == "binance_spot":
            import spot_live
            # Сохраняем полезную часть локального сбора после смены UTC-суток,
            # но только пока соответствующий дневной архив ещё не готов.
            today = spot_live.day_start()
            for day, begin, end in archive_days(src, t0, t1):
                if day in ready_days or begin > today:
                    continue
                a, b = max(t0, begin), min(t1, end)
                if b <= a:
                    continue
                live = spot_live.data(symbol, meta["step"], a, b, day=begin)
                if live is not None:
                    p, k, u, until = live
                    parts.append((p, k, u))
                    covered += max(0, min(until, b) - a)
                    if begin == today:
                        live_until = until
        if src == "binance_fut":
            # Архив UTC и REST закрывают разные интервалы: готовые архивные
            # сутки всегда имеют приоритет во избежание повторного счёта.
            import extra_spot_live
            for day, begin, end in archive_days(src, t0, t1):
                if day in ready_days: continue
                a=max(t0,begin); b=min(t1,end)
                if b<=a: continue
                p,k,u,direct_covered,until,direct_pending=extra_spot_live.data(symbol,meta["step"],a,b,'binance_fut')
                parts.append((p,k,u));covered+=direct_covered
                if until is not None:live_until=max(live_until or 0,until)
                counts["pending"]+=int(direct_pending)
            counts["error"]+=int(extra_spot_live.has_error(symbol,meta["step"],'binance_fut'))
        if src in ("htx_spot", "htx_fut"):
            # По готовности архива UTC+8 заменяем REST в его интервале целиком.
            # Оставшиеся минуты — только если их сделки и свечи совпали.
            import htx_recent
            for day, begin, end in archive_days(src, t0, t1):
                if day in ready_days: continue
                a=max(t0,begin); b=min(t1,end)
                if b<=a: continue
                try:
                    p,k,u,recent_covered,until=htx_recent.data(symbol,meta["step"],a,b,src)
                    parts.append((p,k,u));covered+=recent_covered
                    if until is not None: live_until=max(live_until or 0,until)
                except Exception as err:
                    counts["error"]+=1
                    print(f"HTX recent {src} {symbol}: {err!r}",flush=True)
        if src in ("okx_spot", "okx_fut"):
            # Архив OKX разбит по UTC+8: REST добавляется только в те окна,
            # чей архив ещё не готов, иначе один и тот же объём попал бы дважды.
            import extra_spot_live
            for day, begin, end in archive_days(src, t0, t1):
                if day in ready_days: continue
                a=max(t0,begin); b=min(t1,end)
                if b<=a: continue
                p,k,u,rest_covered,until,rest_pending=extra_spot_live.data(symbol,meta["step"],a,b,src)
                parts.append((p,k,u));covered+=rest_covered
                live_until=until if until is not None else live_until
                counts["pending"]+=int(rest_pending)
            counts["error"]+=int(extra_spot_live.has_error(symbol,meta["step"],src))
        if src in ("gate_spot", "gate_fut"):
            import gate_live
            market = "spot" if src == "gate_spot" else "fut"
            p, k, u, gate_covered, live_until, gate_pending = gate_live.data(symbol, meta["step"], t0, t1, market)
            parts.append((p, k, u))
            covered += gate_covered
            counts["pending"] += int(gate_pending)
        if src in ("bitget_spot", "bitget_fut"):
            import bitget_live
            market = "spot" if src == "bitget_spot" else "fut"
            p, k, u, bitget_covered, live_until, bitget_pending = bitget_live.data(symbol, meta["step"], t0, t1, market)
            parts.append((p, k, u))
            covered += bitget_covered
            counts["pending"] += int(bitget_pending)
        if src == "mexc_fut":
            # 100 последних сделок, без архивной истории; только минуты,
            # прошедшие сверку со свечным количеством контрактов и оборотом.
            import mexc_futures_recent
            try:
                p,k,u,recent_covered,live_until=mexc_futures_recent.data(symbol,meta["step"],t0,t1)
                parts.append((p,k,u));covered+=recent_covered
            except Exception as err:
                counts["error"]+=1
                print(f"MEXC recent {symbol}: {err!r}",flush=True)
        if src in ("kraken_spot", "coinbase_spot", "mexc_spot"):
            import extra_spot_live
            market = src.split("_")[0]
            p, k, u, direct_covered, live_until, direct_pending = extra_spot_live.data(symbol, meta["step"], t0, t1, market)
            parts.append((p, k, u))
            covered += direct_covered
            counts["pending"] += int(direct_pending)
            counts["error"] += int(extra_spot_live.has_error(symbol, meta["step"], market))
        info.append({"id": src, "name": SOURCES[src][0], "coverage": min(1, covered / (t1 - t0)), "fallback": fallback,
                     "liveTo": live_until, "bigAvailable": src != "mexc_spot",
                     "coverageKind": "time_available_not_completeness",
                     "contractMultiplierUnverified": src in ("okx_fut", "gate_fut", "mexc_fut"), **counts})
        chunks.append(tuple(np.concatenate([part[i] for part in parts]) for i in range(3)) if parts
                      else (np.empty(0, np.int32), np.empty(0, np.uint8), np.empty(0, np.float32)))
    return info, chunks


def split_codes(table, level):
    """Таблица «строка × код» → столбцы: покупки, продажи, крупные покупки, крупные продажи."""
    return np.stack([table[:, 0::2].sum(axis=1), table[:, 1::2].sum(axis=1),
                     table[:, 2 * level::2].sum(axis=1), table[:, 2 * level + 1::2].sum(axis=1)], axis=1)


def rounded(values):
    return [round(float(x)) for x in values]


def profile(loader, symbol, sources, t0, t1, row_mode, row_value, va_percent, big=1_000_000, only_big=False, raw=False):
    requested_t0, requested_t1 = t0, t1
    if row_mode not in ("count", "usd") or not math.isfinite(row_value) or row_value <= 0 or not math.isfinite(va_percent) or not 0 < va_percent <= 100:
        raise ValueError("Неверные параметры строк или Value Area")
    sources, t0, t1, meta, level = prepare(symbol, sources, t0, t1, big)
    step = meta["step"]
    info, chunks = collect(loader, symbol, sources, t0, t1, meta, raw)

    result = {"rows": [], "sources": info, "from": t0, "to": t1, "step": step, "big": big, "onlyBig": only_big,
              "pending": sum(i["pending"] for i in info), "requestedFrom": requested_t0, "requestedTo": requested_t1}
    all_bins = np.concatenate([c[0] for c in chunks])
    if all_bins.size == 0:
        return result

    low, high = int(all_bins.min()), int(all_bins.max())
    height = (high - low + 1) * step / max(2, row_value) if row_mode == "count" else row_value
    per_row = max(1, round((_nice(max(height, step)) if row_mode == "count" else max(height, step)) / step))
    if (high - low) // per_row > 1500:
        per_row = -(-(high - low + 1) // 1500)
    first = low // per_row
    n = high // per_row - first + 1

    tables = [np.bincount((p // per_row - first) * 16 + k, weights=u, minlength=n * 16).reshape(n, 16) for p, k, u in chunks]
    total = sum(tables)
    columns = split_codes(total, level)                              # все сделки
    pick = slice(2, 4) if only_big else slice(0, 2)                  # что попадает под фильтр
    shown = [split_codes(t, level)[:, pick] for t in tables]
    volume = columns[:, pick].sum(axis=1).tolist()

    row_height = per_row * step
    price = lambda i: round((first + i) * row_height, 10)
    for i in range(n):
        if columns[i, 0] + columns[i, 1] <= 0:
            continue
        result["rows"].append([price(i), rounded(columns[i]),
                               rounded(s[i, 0] + s[i, 1] for s in shown),
                               rounded(s[i, 0] - s[i, 1] for s in shown)])
    for item, s in zip(info, shown):
        item["buy"], item["sell"] = rounded(s.sum(axis=0))
    result.update(rowHeight=round(row_height, 10), totals=rounded(columns.sum(axis=0)),
                  levels=[[threshold, *rounded([total[:, 2 * j::2].sum(), total[:, 2 * j + 1::2].sum()])]
                          for j, threshold in enumerate(LEVELS, start=1)])
    if sum(volume) > 0:
        poc, lo, hi = value_area(volume, va_percent)
        result.update(poc=round(price(poc) + row_height / 2, 10), vah=price(hi + 1), val=price(lo))
    else:
        result.update(poc=None, vah=None, val=None)
    return result


def sweep(loader, symbol, sources, chart_src, t0, t1, edge, side, big=1_000_000, raw=False):
    """Разбор свечи, пробившей уровень: что прошло за уровнем (на бирже графика) и всего по рынку."""
    if not math.isfinite(edge) or edge <= 0:
        raise ValueError("Неверный уровень цены")
    if side not in ("high", "low") or chart_src not in ("binance_fut", "binance_spot", "bybit_fut", "bybit_spot"):
        raise ValueError("Неверный запрос разбора выноса")
    chosen = set(sources)
    sources, t0, t1, meta, level = prepare(symbol, [*sources, chart_src], t0, t1, big)     # биржа графика нужна всегда
    info, chunks = collect(loader, symbol, sources, t0, t1, meta, raw)

    def summary(k, u):
        codes = np.bincount(k, weights=u, minlength=16)[None, :]
        return rounded(split_codes(codes, level)[0])

    p, k, u = chunks[sources.index(chart_src)]
    edge_bin = math.floor(edge / meta["step"] + 1e-6)
    outside = p > edge_bin if side == "high" else p < edge_bin       # цена строго за уровнем
    chart_info = info[sources.index(chart_src)]
    result = {"beyond": summary(k[outside], u[outside]) if chart_info["coverage"] > 0 else None, "chartCoverage": chart_info["coverage"], "chartPending": chart_info["pending"], "big": big, "from": t0, "to": t1, "sources": [], "pending": sum(i["pending"] for i in info)}
    for item, (_, k, u) in zip(info, chunks):
        if item["id"] in chosen:                                     # в «всю свечу» идут только отмеченные биржи
            result["sources"].append({**item, "values": summary(k, u)})
    result["candleCoverageComplete"] = bool(result["sources"]) and all(i["coverage"] >= 0.999 for i in result["sources"])
    result["candle"] = ([sum(column) for column in zip([0] * 4, *(i["values"] for i in result["sources"]))]
                        if any(i["coverage"] > 0 for i in result["sources"]) else None)
    return result
