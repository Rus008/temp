"""Дозагрузка публичных агрегированных сделок Binance Spot за текущие UTC-сутки.

Только один рынок; отслеживаем время обработанного участка, а не объявляем
завтрашние/другие биржи заполненными. Сырые aggTrades и состояние записи
фиксируются атомарно; после перезапуска идентификаторы не пересчитываются.
"""
from contextlib import closing
import datetime as dt
import json
import math
import os
import sqlite3
import threading
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import numpy as np

from engine import CACHE, LEVELS, DAY_MS, split_symbol

_lock = threading.Lock()
_db_init_lock = threading.Lock()
_running = set()
_slots = threading.BoundedSemaphore(2)


def day_start():
    return int(time.time() * 1000) // DAY_MS * DAY_MS


def db_path(symbol, step, day):
    folder = os.path.join(CACHE, 'live-spot', symbol)
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, f'{day}-{step:g}.sqlite3')


def connect(path):
    db = sqlite3.connect(path, timeout=20)
    try:
        # Инициализация и переключение WAL не должны гоняться с первым читателем.
        with _db_init_lock:
            db.execute('PRAGMA busy_timeout=20000')
            db.execute('PRAGMA journal_mode=WAL')
            db.execute('CREATE TABLE IF NOT EXISTS bins (minute INTEGER, price INTEGER, code INTEGER, value REAL, PRIMARY KEY(minute,price,code)) WITHOUT ROWID')
            db.execute('CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id=1), last_id INTEGER, covered INTEGER, carry TEXT)')
            db.commit()
        return db
    except Exception:
        db.close()
        raise



def process_page(rows, carry, step, cutoff):
    """Последняя миллисекунда остаётся в carry — порог удара считается без разрыва страницы."""
    entries = carry + [r for r in rows if int(r['T']) < cutoff]
    if not entries:
        return [], [], None
    last_t = int(entries[-1]['T'])
    complete = [r for r in entries if int(r['T']) < last_t]
    rest = [r for r in entries if int(r['T']) == last_t]
    if not complete: return [], rest, None
    bursts = {}
    for r in complete:
        key = (int(r['T']), bool(r['m']))
        bursts[key] = bursts.get(key, 0.0) + float(r['p']) * float(r['q'])
    buckets = {}
    for r in complete:
        price, qty, ts, sell = float(r['p']), float(r['q']), int(r['T']), bool(r['m'])
        # Бин и классификация идентичны архивному engine.aggregate.
        level = sum(bursts[(ts, sell)] >= threshold for threshold in LEVELS)
        k = (ts // 60000, math.floor(price / step + 1e-6), level * 2 + int(sell))
        buckets[k] = buckets.get(k, 0.0) + price * qty
    return [(m, p, k, v) for (m,p,k),v in buckets.items()], rest, last_t


def validate_binance_page(rows, prev_id, day, previous_carry):
    """Защита от пропуска ID внутри страницы и обратного хода времени."""
    previous_time = int(previous_carry[-1]['T']) if previous_carry else None
    expected = prev_id + 1 if prev_id is not None else None
    for r in rows:
        ident, ts = int(r['a']), int(r['T'])
        if expected is not None and ident != expected:
            raise ValueError('Пропуск или повтор идентификатора внутри страницы Binance')
        if ts < day or (previous_time is not None and ts < previous_time):
            raise ValueError('Нарушен порядок времени сделок Binance')
        price, quantity = float(r['p']), float(r['q'])
        if not math.isfinite(price * quantity) or price <= 0 or quantity <= 0 or not isinstance(r['m'], bool):
            raise ValueError('Некорректная сделка Binance')
        previous_time = ts
        expected = ident + 1


def worker(symbol, step, day):
    token = (symbol, step, day)
    try:
        with _slots:
            with closing(connect(db_path(symbol,step,day))) as db:
                while day == day_start():
                    state = db.execute('SELECT last_id, covered, carry FROM state WHERE id=1').fetchone()
                    prev_id, covered, carry = (state[0],state[1],json.loads(state[2])) if state else (None,day,[])
                    params = {'symbol':symbol, 'limit':1000}
                    params['fromId' if prev_id is not None else 'startTime'] = prev_id+1 if prev_id is not None else day
                    req=Request('https://data-api.binance.vision/api/v3/aggTrades?'+urlencode(params), headers={'User-Agent':'MarketViewer/1.0'})
                    try:
                        with urlopen(req, timeout=20) as r: rows=json.load(r)
                        if not isinstance(rows,list): raise ValueError('Неверный формат сделок')
                        if not rows:
                            time.sleep(3); continue
                        validate_binance_page(rows, prev_id, day, carry)
                        batch, carry, until = process_page(rows,carry,step,day+DAY_MS)
                        last_id = int(rows[-1]['a'])
                        with db:
                            db.executemany('INSERT INTO bins VALUES(?,?,?,?) ON CONFLICT(minute,price,code) DO UPDATE SET value=value+excluded.value',batch)
                            db.execute('INSERT OR REPLACE INTO state VALUES(1,?,?,?)',(last_id,max(covered,until or covered),json.dumps(carry,separators=(',',':'))))
                        if len(rows)<1000: time.sleep(3)
                        else: time.sleep(.5)  # 2 запроса/с, с запасом под ограничения API
                    except Exception as e:
                        print('Binance spot live:',symbol,str(e),flush=True)
                        time.sleep(12)
    finally:
        with _lock: _running.discard(token)


def ensure(symbol, step):
    split_symbol(symbol)
    if not symbol.endswith('USDT'): return
    day=day_start();token=(symbol,step,day)
    with _lock:
        if token in _running:return
        _running.add(token)
    threading.Thread(target=worker,args=token,daemon=True,name='spot-live-'+symbol).start()


def data(symbol, step, t0, t1, day=None):
    """Минуты из кэша суток; работник запускается только для текущих UTC-суток."""
    today=day_start()
    day=today if day is None else day
    if t1 <= day or t0 >= day+DAY_MS:
        return None
    if day == today:
        ensure(symbol,step)
    path=db_path(symbol,step,day)
    if not os.path.exists(path): return None
    with closing(connect(path)) as db:
        state=db.execute('SELECT covered FROM state WHERE id=1').fetchone()
        if not state:return None
        # В БД последняя минута может быть обработана лишь частично.
        # Не выдаём её за полностью покрытую и не включаем в суммы.
        covered=state[0]//60000*60000
        start=-(-max(t0,day)//60000)*60000
        end=min(t1,covered)//60000*60000
        if end <= start:return (np.empty(0,np.int64),np.empty(0,np.uint8),np.empty(0,np.float64),covered)
        rows=db.execute('SELECT price,code,SUM(value) FROM bins WHERE minute>=? AND minute<? GROUP BY price,code',
                        (start//60000,end//60000)).fetchall()
    return (np.array([x[0] for x in rows],np.int64),np.array([x[1] for x in rows],np.uint8),np.array([x[2] for x in rows],np.float64),covered)
