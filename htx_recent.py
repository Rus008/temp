"""Недавние сделки HTX: только отдельные минуты, сверенные со свечами биржи.

REST отдаёт ограниченное число последних групп, без курсора старой истории.
Не предполагаем, что за пределами этой выборки не было сделок.
"""
import json
import math
import threading
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import numpy as np
from engine import split_symbol
from spot_live import process_page
import verified_minutes
import htx_trade_stream

_cache={}
_lock=threading.Lock()
MINUTE=60_000


def _get(url, params):
    req=Request(url+'?'+urlencode(params),headers={'User-Agent':'MarketViewer/1.0','Cache-Control':'no-cache'})
    with urlopen(req,timeout=15) as response:
        result=json.load(response)
    if result.get('status')!='ok' or not isinstance(result.get('data'),list):
        raise ValueError('HTX: неверный ответ публичного API')
    return result


def _snapshot(symbol, market):
    base,_=split_symbol(symbol)
    if market=='htx_spot':
        root='https://api.huobi.pro/market/'
        params={'symbol':symbol.lower()}
        expected='market.'+symbol.lower()
    elif market=='htx_fut':
        root='https://api.hbdm.com/linear-swap-ex/market/'
        params={'contract_code':base+'-USDT'}
        expected='market.'+base+'-USDT'
    else:
        raise ValueError('HTX: неизвестный рынок')
    trades=_get(root+'history/trade',{**params,'size':2000})
    candles=_get(root+'history/kline',{**params,'period':'1min','size':120})
    if trades.get('ch')!=expected+'.trade.detail' or candles.get('ch')!=expected+'.kline.1min':
        raise ValueError('HTX: неверный символ или рынок')
    now=int(time.time()*1000)
    timestamps=[int(trades.get('ts',0)),int(candles.get('ts',0))]
    if any(abs(t-now)>120_000 for t in timestamps):
        raise ValueError('HTX: устаревший ответ или неточное время сервера')
    return trades,candles,min(now,*timestamps)


def _validated(trades, candles, now, market, start=None):
    """Словарь minute -> нормализованные сделки; не прошедшие проверку исключены."""
    rows=[]; ids=set()
    for group in trades['data']:
        if not isinstance(group.get('data'),list):raise ValueError('HTX: неверная группа сделок')
        for x in group['data']:
            ident=str(x.get('trade-id') if market=='htx_spot' else x.get('id'))
            direction=x.get('direction'); t=int(x['ts']);price=float(x['price'])
            qty=float(x['amount'] if market=='htx_spot' else x['quantity'])
            if ident=='None' or ident in ids or direction not in ('buy','sell') or t<=0 or not math.isfinite(price*qty) or price<=0 or qty<=0:
                raise ValueError('HTX: повтор или неверная сделка')
            if market=='htx_fut':
                quote=float(x['trade_turnover'])
                if not math.isfinite(quote) or not math.isclose(price*qty,quote,rel_tol=1e-6,abs_tol=1e-8):
                    raise ValueError('HTX: несоответствие номинала сделки')
            ids.add(ident);rows.append({'a':ident,'T':t,'p':price,'q':qty,'m':direction=='sell'})
    if not rows:
        return {}
    earliest=min(x['T'] for x in rows) if start is None else int(start)
    # Доверяем только минутам целиком внутри снимка и не ближе минуты к текущему времени.
    safe_end=(now-MINUTE)//MINUTE*MINUTE
    groups={}
    for x in rows:
        m=x['T']//MINUTE*MINUTE
        if m>=earliest and m+MINUTE<=safe_end:
            groups.setdefault(m,[]).append(x)
    verified={}; seen_candles=set()
    for c in candles['data']:
        m=int(c['id'])*1000
        if m in seen_candles: raise ValueError('HTX: повтор свечи')
        seen_candles.add(m)
        if m < earliest or m+MINUTE>safe_end:continue
        values=groups.get(m,[])
        try:
            count=int(c['count']); qty=float(c['amount']); turnover=float(c['vol'] if market=='htx_spot' else c['trade_turnover'])
        except (KeyError,ValueError,TypeError):continue
        if count<0 or not all(math.isfinite(v) and v>=0 for v in (qty,turnover)):continue
        q=sum(x['q'] for x in values); v=sum(x['p']*x['q'] for x in values)
        if len(values)==count and math.isclose(q,qty,rel_tol=1e-6,abs_tol=1e-8) and math.isclose(v,turnover,rel_tol=1e-6,abs_tol=1e-8):
            verified[m]=values
    return verified


def _cached_snapshot(symbol,market):
    key=(symbol,market)
    with _lock:
        item=_cache.get(key)
        if item and time.monotonic()-item[0]<10:return item[1]
        trades,candles,now=_snapshot(symbol,market)
        data=_validated(trades,candles,now,market)
        # Поток и REST сверяются независимо, совпадающие минуты не суммируются.
        streamed,ws_start=htx_trade_stream.snapshot_info(symbol,market)
        if streamed:
            try:
                checked=_validated({'data':[{'data':streamed}]},candles,now,market,start=ws_start)
                data.update(checked)
            except (KeyError,TypeError,ValueError) as err:
                print(f'HTX WS {market} {symbol}: выборка отклонена: {err}',flush=True)
        _cache[key]=(time.monotonic(),data)
        return data


def data(symbol,step,start,end,market):
    """Агрегаты и сумма проверенных минут [start,end); непроверенные не добавляем."""
    split_symbol(symbol)
    if market not in ('htx_spot','htx_fut') or start%MINUTE or end%MINUTE or end<=start:
        raise ValueError('HTX: неверный интервал')
    # Сохраняем только независимо сверенные минуты; архив имеет приоритет в engine.
    now=int(time.time()*1000)
    snapshot=verified_minutes.read(market,symbol,start,end)
    if end>now-120*MINUTE and start<now:
        htx_trade_stream.start(symbol,market)
        try:
            verified_minutes.store(market,symbol,_cached_snapshot(symbol,market))
            snapshot=verified_minutes.read(market,symbol,start,end)
        except Exception as err:
            if not snapshot: raise
            print(f'HTX recent {market} {symbol}: используем ранее проверенный кэш: {err}',flush=True)
    selected=sorted(m for m in snapshot if start<=m and m+MINUTE<=end)
    entries=sorted((x for m in selected for x in snapshot[m]),key=lambda x:(x['T'],int(x['a'])))
    sentinel={'a':'0','T':end,'p':'1','q':'0','m':False}
    buckets,_,_=process_page(entries+[sentinel],[],step,end+1) if entries else ([],[],None)
    return (np.asarray([r[1] for r in buckets],np.int64),np.asarray([r[2] for r in buckets],np.uint8),
            np.asarray([r[3] for r in buckets],np.float64),len(selected)*MINUTE,
            max((m+MINUTE for m in selected),default=None))
