"""Ограниченный снимок MEXC USDT perpetual: минуты с проверкой по свечам."""
import json, math, threading, time
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import numpy as np
from engine import split_symbol
from spot_live import process_page
import verified_minutes
import mexc_trade_stream

MINUTE=60000
_lock=threading.Lock();_cache={}

def _get(path,params):
    req=Request('https://contract.mexc.com/api/v1/contract/'+path+'?'+urlencode(params),headers={'User-Agent':'MarketViewer/1.0','Cache-Control':'no-cache'})
    with urlopen(req,timeout=15) as f:data=json.load(f)
    if data.get('success') is not True or data.get('code')!=0:raise ValueError('MEXC Futures: неверный ответ биржи')
    return data.get('data')

def _snapshot(symbol):
    base,_=split_symbol(symbol);inst=base+'_USDT';now=int(time.time()*1000)
    meta=_get('detail',{'symbol':inst})
    if not isinstance(meta,dict) or meta.get('symbol')!=inst or meta.get('quoteCoin')!='USDT' or meta.get('settleCoin')!='USDT' or meta.get('baseCoin')!=base:
        raise ValueError('MEXC Futures: неподтверждённый USDT контракт')
    mult=float(meta['contractSize'])
    if not math.isfinite(mult) or mult<=0:raise ValueError('MEXC Futures: неверный размер контракта')
    trades=_get('deals/'+inst,{'limit':100})
    candles=_get('kline/'+inst,{'interval':'Min1','start':now//1000-3600,'end':now//1000})
    return trades,candles,mult,min(now,int(time.time()*1000))

def _validated(trades,candles,mult,now,limit=100,start=None):
    if not isinstance(trades,list) or len(trades)>limit or not isinstance(candles,dict):
        raise ValueError('MEXC Futures: неверная выборка')
    if not trades:return {}
    rows=[]
    for r in trades:
        try:t=int(r['t']);p=float(r['p']);v=float(r['v']);side=r['T']
        except (KeyError,TypeError,ValueError) as e:raise ValueError('MEXC Futures: неверная сделка') from e
        if side not in (1,2) or t<=0 or t>now+60000 or not math.isfinite(p*v) or p<=0 or v<=0:
            raise ValueError('MEXC Futures: неверная сделка')
        rows.append({'T':t,'p':p,'contracts':v,'q':v*mult,'m':side==2})
    # Слишком старый снимок может быть кэшем посредника; не подтверждаем минуты.
    if max(x['T'] for x in rows)<now-5*MINUTE:return {}
    earliest=min(x['T'] for x in rows) if start is None else int(start);safe_end=(now-MINUTE)//MINUTE*MINUTE
    times,vols,amounts=candles.get('time'),candles.get('vol'),candles.get('amount')
    if not all(isinstance(x,list) for x in (times,vols,amounts)) or not len(times)==len(vols)==len(amounts):
        raise ValueError('MEXC Futures: неверные свечи')
    grouped={};verified={};seen=set()
    for row in rows:grouped.setdefault(row['T']//MINUTE*MINUTE,[]).append(row)
    for t,volume,amount in zip(times,vols,amounts):
        m=int(t)*1000
        if m in seen:raise ValueError('MEXC Futures: повтор свечи')
        seen.add(m)
        if m<earliest or m+MINUTE>safe_end:continue
        try: volume=float(volume);amount=float(amount)
        except (ValueError,TypeError):continue
        if not all(math.isfinite(x) and x>=0 for x in (volume,amount)):continue
        items=grouped.get(m,[])
        contracts=sum(r['contracts'] for r in items);turnover=sum(r['p']*r['q'] for r in items)
        if math.isclose(contracts,volume,rel_tol=1e-6,abs_tol=1e-8) and math.isclose(turnover,amount,rel_tol=1e-6,abs_tol=.0001):
            verified[m]=items
    return verified

def _cached(symbol):
    with _lock:
        old=_cache.get(symbol)
        if old and time.monotonic()-old[0]<10:return old[1]
        trades,candles,mult,now=_snapshot(symbol)
        values=_validated(trades,candles,mult,now)
        # WS и REST не склеиваются по ID: каждая минута целиком отдельно
        # проходит ту же проверку объёма и оборота; выбираем один источник.
        streamed,ws_start=mexc_trade_stream.snapshot_info(symbol)
        if streamed:
            try:
                ws_values=_validated(streamed,candles,mult,now,limit=mexc_trade_stream.MAX_ROWS,start=ws_start)
                values.update(ws_values)
            except (KeyError,TypeError,ValueError) as err:
                print(f'MEXC WS {symbol}: выборка отклонена: {err}',flush=True)
        _cache[symbol]=(time.monotonic(),values);return values

def data(symbol,step,start,end):
    split_symbol(symbol)
    if start%MINUTE or end%MINUTE or end<=start:raise ValueError('MEXC Futures: неверный интервал')
    now=int(time.time()*1000)
    verified=verified_minutes.read('mexc_fut',symbol,start,end)
    if end>now-60*MINUTE and start<now:
        mexc_trade_stream.start(symbol)
        try:
            verified_minutes.store('mexc_fut',symbol,_cached(symbol))
            verified=verified_minutes.read('mexc_fut',symbol,start,end)
        except Exception as err:
            if not verified: raise
            print(f'MEXC recent {symbol}: используем ранее проверенный кэш: {err}',flush=True)
    selected=sorted(m for m in verified if start<=m and m+MINUTE<=end)
    rows=sorted((r for m in selected for r in verified[m]),key=lambda r:r['T'])
    sentinel={'T':end,'p':1,'q':0,'m':False}
    buckets,_,_=process_page(rows+[sentinel],[],step,end+1) if rows else ([],[],None)
    return (np.asarray([x[1] for x in buckets],np.int64),np.asarray([x[2] for x in buckets],np.uint8),
            np.asarray([x[3] for x in buckets],np.float64),len(selected)*MINUTE,
            max((m+MINUTE for m in selected),default=None))
