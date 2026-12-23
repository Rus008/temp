"""Текущие публичные свечи Binance Spot с официального рыночного API."""
import json
import time
from urllib.parse import urlencode
from urllib.request import urlopen, Request
from urllib.error import HTTPError, URLError
import engine

INTERVALS = {1:'1m', 5:'5m', 15:'15m', 60:'1h', 240:'4h', 1440:'1d'}

def candles(symbol, tf, start, src="binance_spot"):
    if src in ("bybit_spot", "bybit_fut"):
        import bybit_candles
        now = int(time.time()*1000)
        if start < now - 3*86400000 or start > now + tf*60000: raise ValueError("Период живых свечей вне последних трёх суток")
        return bybit_candles.candles(symbol, tf, start, now, src)
    if src not in ("binance_spot", "binance_fut"): raise ValueError("Неизвестный источник свечей")
    engine.split_symbol(symbol)
    if not symbol.endswith('USDT') or tf not in INTERVALS:
        raise ValueError('Нужны пара USDT и поддерживаемый таймфрейм')
    now = int(time.time()*1000)
    width = tf*60000
    if start < now - 3*86400000 or start > now + width:
        raise ValueError('Период живых свечей должен находиться в пределах последних трёх суток')
    start = start // width * width
    rows = []
    for _ in range(5):
        query = urlencode({'symbol':symbol,'interval':INTERVALS[tf],'startTime':start,'limit':1000})
        base = 'https://data-api.binance.vision/api/v3/klines?' if src == 'binance_spot' else 'https://fapi.binance.com/fapi/v1/klines?'
        req = Request(base + query,headers={'User-Agent':'MarketViewer/1.0'})
        try:
            with urlopen(req,timeout=15) as response:
                part = json.load(response)
        except HTTPError as err:
            raise ValueError(f'Binance API вернул HTTP {err.code}') from err
        except (URLError, TimeoutError) as err:
            raise ValueError('Не удалось получить свечи Binance') from err
        if not isinstance(part,list):
            raise ValueError('Биржа вернула неверный формат свечей')
        rows.extend(part)
        if len(part) < 1000: break
        start = int(part[-1][0])+width
    else:
        raise ValueError('Не удалось полностью загрузить свечи: превышен лимит страниц')
    return {'t':[int(x[0]) for x in rows], 'o':[float(x[1]) for x in rows], 'h':[float(x[2]) for x in rows],
            'l':[float(x[3]) for x in rows], 'c':[float(x[4]) for x in rows], 'v':[float(x[7]) for x in rows],
            'b':[float(x[10]) for x in rows], 'oi':[None for x in rows], 'updated':now}
