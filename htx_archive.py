"""Проверка дневного архива HTX USDT perpetual по свече за те же UTC+8 сутки."""
import datetime as dt
import json
import math
import urllib.parse
import urllib.request
import zipfile

import numpy as np
import pandas as pd


def _daily_candle(symbol, start_sec):
    base = symbol[:-4]
    params = urllib.parse.urlencode({'contract_code': f'{base}-USDT', 'period': '1day',
                                    'from': start_sec, 'to': start_sec})
    req = urllib.request.Request('https://api.hbdm.com/linear-swap-ex/market/history/kline?' + params,
                                 headers={'User-Agent': 'dollar-profile/1.0'})
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.load(resp)
    if data.get('status') != 'ok':
        raise ValueError('HTX не вернула контрольную дневную свечу')
    matches = [v for v in data.get('data', []) if int(v.get('id', -1)) == start_sec]
    if len(matches) != 1:
        raise ValueError('Нет однозначной дневной свечи HTX для архива')
    return matches[0]


def validate_futures_archive(path, symbol, day, candle=None):
    """Вернуть базовых монет на контракт после сверки архива с дневной свечой.

    В проверенных HTX USDT-perpetual свечах vol/amount/turnover двусторонние,
    а архив — односторонний; count совпадает с числом архивных строк.
    ID и даже полное содержимое строки могут повторяться — не удаляем их.
    При несовпадении не считаем архив покрытым.
    """
    date = dt.date.fromisoformat(day)
    start = int(dt.datetime(date.year, date.month, date.day, tzinfo=dt.timezone.utc).timestamp()) - 8*3600
    base = symbol[:-4]
    inst = f'{base}-USDT-PERP'
    candle = _daily_candle(symbol, start) if candle is None else candle
    if int(candle.get('id', -1)) != start:
        raise ValueError('Неверная граница дневной свечи HTX')
    try:
        cv, ca, ct, cc = (float(candle['vol']), float(candle['amount']),
                          float(candle['trade_turnover']), int(candle['count']))
    except (KeyError, TypeError, ValueError) as e:
        raise ValueError('Неполная свеча HTX') from e
    if not all(math.isfinite(x) and x > 0 for x in (cv, ca, ct)) or cc <= 0:
        raise ValueError('Пустая или некорректная свеча HTX')
    multiplier = ca / cv
    count, contracts, turnover = 0, 0.0, 0.0
    with zipfile.ZipFile(path) as archive:
        members = [n for n in archive.namelist() if not n.endswith('/')]
        if len(members) != 1 or not members[0].endswith('.csv'):
            raise ValueError('Неизвестное содержимое архива HTX')
        with archive.open(members[0]) as file:
            for df in pd.read_csv(file, usecols=['instId', 'px', 'side', 'size', 'ts'], chunksize=400_000):
                price = df.px.to_numpy(float); size = df['size'].to_numpy(float)
                times = df.ts.to_numpy(np.int64)
                if len(times) and np.max(times) > 10**14:
                    times = times // 1000
                if (not df.instId.eq(inst).all() or not df.side.isin(['buy', 'sell']).all()
                    or not np.isfinite(price).all() or not np.isfinite(size).all()
                    or np.any(price <= 0) or np.any(size <= 0)
                    or np.any(times < start*1000) or np.any(times >= (start+86400)*1000)):
                    raise ValueError('Некорректные сделки или границы архива HTX')
                count += len(df); contracts += float(size.sum()); turnover += float(np.dot(price, size))*multiplier
    def close(a, b):
        return abs(a-b) <= max(1e-8, abs(b)*1e-6)
    if count != cc or not close(contracts*2, cv) or not close(turnover*2, ct):
        raise ValueError('Архив HTX не совпадает с дневной свечой по числу сделок или обороту')
    return multiplier
