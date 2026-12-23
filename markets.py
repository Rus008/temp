"""Публичные 24-часовые показатели USDT-рынков. Значения отсутствующих полей не выдумываются."""
import json
import time
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

URLS = {
    ('binance','spot'): 'https://data-api.binance.vision/api/v3/ticker/24hr',
    ('binance','fut'): 'https://fapi.binance.com/fapi/v1/ticker/24hr',
    ('bybit','spot'): 'https://api.bybit.com/v5/market/tickers?category=spot',
    ('bybit','fut'): 'https://api.bybit.com/v5/market/tickers?category=linear',
}
_cache = {}

def number(v):
    try:
        n = float(v)
        return n if abs(n) != float('inf') and n == n else None
    except (ValueError, TypeError):
        return None

def parse_market(exchange, market, raw):
    if exchange == 'bybit':
        if raw.get('retCode') != 0:
            raise ValueError('Биржа не вернула список рынков')
        raw = raw.get('result', {}).get('list', [])
    if not isinstance(raw, list):
        raise ValueError('Неожиданный ответ биржи')
    rows = []
    for x in raw:
        symbol = x.get('symbol', '')
        if not symbol.endswith('USDT') or not symbol.isalnum():
            continue
        if exchange == 'binance':
            row = dict(symbol=symbol, price=number(x.get('lastPrice')), change=number(x.get('priceChangePercent')),
                       volume=number(x.get('quoteVolume')), trades=number(x.get('count')))
        else:
            change = number(x.get('price24hPcnt'))
            row = dict(symbol=symbol, price=number(x.get('lastPrice')), change=change * 100 if change is not None else None,
                       volume=number(x.get('turnover24h')), trades=None)
        if row['price'] is not None:
            rows.append(row)
    return rows

def markets(exchange, market):
    key = (exchange, market)
    if key not in URLS:
        raise ValueError('Неизвестная биржа или рынок')
    if key in _cache and time.time() - _cache[key][0] < 30:
        return _cache[key][1]
    try:
        req = Request(URLS[key], headers={'User-Agent': 'MarketViewer/1.0', 'Accept': 'application/json'})
        with urlopen(req, timeout=15) as res:
            raw = json.load(res)
    except HTTPError as e:
        if e.code in (403, 451):
            raise ValueError(f'{exchange} ограничивает доступ к этому API из расположения сервера (HTTP {e.code}).') from e
        raise ValueError(f'Биржа вернула HTTP {e.code}.') from e
    except (URLError, TimeoutError, ValueError) as e:
        raise ValueError('Не удалось загрузить список рынков с биржи.') from e
    result = {'exchange': exchange, 'market': market, 'updated': int(time.time() * 1000), 'rows': parse_market(exchange, market, raw)}
    _cache[key] = (time.time(), result)
    return result
