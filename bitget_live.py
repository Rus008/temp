"""Сделки Bitget Spot и USDT Futures из публичного REST за последние 90 UTC-суток.

Отдельная БД на сутки, прогресс обрабатываемых интервалов фиксируется
атомарно вместе с агрегатами. Закрытые интервалы не обрабатываются дважды.
"""
from contextlib import closing
import json
import os
import threading
import time
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from functools import lru_cache
import numpy as np
from engine import CACHE, DAY_MS, split_symbol
from spot_live import connect, process_page

_guard=threading.Lock()
_workers={}
_slots=threading.BoundedSemaphore(2)
MAX_DAYS=90

def day_start():return int(time.time()*1000)//DAY_MS*DAY_MS

def db_path(symbol,step,day,market='spot'):
    directory=os.path.join(CACHE,'live-bitget-'+market,symbol);os.makedirs(directory,exist_ok=True)
    return os.path.join(directory,f'{day}-{step:g}.sqlite3')

def get_window(symbol, start, end, market='spot'):
    """Bitget public fills-history; cursor is exclusive, time range is [start,end)."""
    split_symbol(symbol)
    params={'symbol':symbol,'startTime':start,'endTime':end-1,'limit':1000}
    if market != 'spot': params['productType']='USDT-FUTURES'
    path='spot' if market == 'spot' else 'mix'
    result=[]; seen=set(); cursor=None
    for _ in range(10000):
        if cursor is not None: params['idLessThan']=str(cursor)
        req=Request('https://api.bitget.com/api/v2/'+path+'/market/fills-history?'+urlencode(params),headers={'User-Agent':'MarketViewer/1.0'})
        with urlopen(req,timeout=20) as response: payload=json.load(response)
        if payload.get('code') != '00000' or not isinstance(payload.get('data'),list):
            raise ValueError('Bitget: '+str(payload.get('msg','неверный ответ')))
        rows=payload['data']; ids=[]
        for r in rows:
            ident=int(r['tradeId']); ids.append(ident)
            if ident in seen or (cursor is not None and ident >= cursor): raise ValueError('Bitget: повтор или неверный курсор')
            seen.add(ident)
            t=int(r['ts']); side=r['side'].lower()
            if side not in ('buy','sell'): raise ValueError('Bitget: неизвестная сторона')
            if start <= t < end:
                result.append({'a':str(ident),'T':t,'p':r['price'],'q':r['size'],'m':side=='sell'})
        if len(rows)<1000:break
        next_cursor=min(ids)
        if cursor is not None and next_cursor>=cursor: raise ValueError('Bitget: курсор не изменился')
        cursor=next_cursor
        time.sleep(.12)
    else: raise ValueError('Bitget: превышен лимит страниц')
    result.sort(key=lambda r:(r['T'],int(r['a'])))
    return result

def boundary(day):
    return min(day+DAY_MS, int(time.time()*1000)//60000*60000)

def progress(symbol,step,day,market='spot'):
    path=db_path(symbol,step,day,market)
    if not os.path.exists(path):return day
    with closing(connect(path)) as db:
        row=db.execute('SELECT covered FROM state WHERE id=1').fetchone()
        return row[0] if row else day

def worker(key):
    symbol,step,market=key
    try:
        while True:
            with _guard:
                request=_workers.get(key)
                if not request or time.monotonic()-request['used']>75:break
                days=sorted(request['days'].items(),reverse=True)
            job=None
            for day,target in days:
                done=progress(symbol,step,day,market); limit=min(boundary(day),target)
                if done<limit:
                    job=(day,done,min(done+10*60000,limit,day+DAY_MS));break
            if not job:
                time.sleep(5);continue
            day,start,end=job
            try:
                with _slots:data=get_window(symbol,start,end,market)
                if data:
                    sentinel={'a':'0','T':end,'p':'1','q':'0','m':False}
                    buckets,_,_=process_page(data+[sentinel],[],step,end+1)
                else:buckets=[]
                with closing(connect(db_path(symbol,step,day,market))) as db, db:
                    # Другой процесс мог уже заполнить это окно — не суммируем его повторно.
                    state=db.execute('SELECT covered FROM state WHERE id=1').fetchone()
                    if (state[0] if state else day)!=start:continue
                    db.executemany('INSERT INTO bins VALUES(?,?,?,?) ON CONFLICT(minute,price,code) DO UPDATE SET value=value+excluded.value',buckets)
                    db.execute('INSERT OR REPLACE INTO state VALUES(1,NULL,?,?)',(end,'[]'))
                time.sleep(.3)
            except Exception as e:
                print('Bitget '+market+':',symbol,str(e),flush=True);time.sleep(12)
    finally:
        with _guard:_workers.pop(key,None)

def ensure(symbol,step,days,market='spot'):
    split_symbol(symbol)
    if not symbol.endswith('USDT') or not days:return
    key=(symbol,step,market)
    with _guard:
        if key in _workers:
            for day,target in days.items(): _workers[key]['days'][day]=max(target,_workers[key]['days'].get(day,day))
            _workers[key]['used']=time.monotonic();return
        _workers[key]={'days':dict(days),'used':time.monotonic()}
    threading.Thread(target=worker,args=(key,),daemon=True,name='bitget-'+market+'-'+symbol).start()

def data(symbol,step,t0,t1,market='spot'):
    """Возвращает массивы по дням, сумму покрытого времени и признак загрузки."""
    today=day_start();first=t0//DAY_MS*DAY_MS;last=(t1-1)//DAY_MS*DAY_MS
    # Последние 90 дней. Более старые дни явно остаются без покрытия.
    oldest=today-(MAX_DAYS-1)*DAY_MS
    days=list(range(max(first,oldest),min(last,today)+1,DAY_MS))
    targets={day:min(day+DAY_MS,-(-min(t1,day+DAY_MS)//60000)*60000) for day in days}
    ensure(symbol,step,targets,market)
    prices=[];codes=[];values=[];covered_ms=0;pending=False;live_until=None
    for day in days:
        path=db_path(symbol,step,day,market);start=max(t0,day);end=min(t1,day+DAY_MS)
        if not os.path.exists(path):
            pending |= start < min(end,boundary(day));continue
        with closing(connect(path)) as db:
            state=db.execute('SELECT covered FROM state WHERE id=1').fetchone()
            covered=state[0] if state else day
            stop=min(end,covered)
            covered_ms += max(0,stop-start)
            pending |= stop < min(end,boundary(day))
            if day==today:live_until=covered
            if stop<=start:continue
            rows=db.execute('SELECT price,code,SUM(value) FROM bins WHERE minute>=? AND minute<? GROUP BY price,code',
                            (start//60000,-(-stop//60000))).fetchall()
        prices.extend(x[0] for x in rows);codes.extend(x[1] for x in rows);values.extend(x[2] for x in rows)
    return (np.asarray(prices,np.int64),np.asarray(codes,np.uint8),np.asarray(values,np.float64),covered_ms,live_until,pending)
