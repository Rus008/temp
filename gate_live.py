"""Сделки Gate Spot из публичного REST за последние 30 UTC-суток.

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
MAX_DAYS=30

def day_start():return int(time.time()*1000)//DAY_MS*DAY_MS

def db_path(symbol,step,day,market='spot'):
    directory=os.path.join(CACHE,'live-gate-'+market,symbol);os.makedirs(directory,exist_ok=True)
    return os.path.join(directory,f'{day}-{step:g}.sqlite3')

def get_window(symbol,start,end):
    base,_=split_symbol(symbol); result=[]
    for page in range(1,102):
        params={'currency_pair':base+'_USDT','from':start//1000,'to':end//1000,'limit':1000,'page':page}
        req=Request('https://api.gateio.ws/api/v4/spot/trades?'+urlencode(params),headers={'User-Agent':'MarketViewer/1.0'})
        with urlopen(req,timeout=20) as response: rows=json.load(response)
        if not isinstance(rows,list):raise ValueError('Неверный ответ Gate')
        for r in rows:
            t=int(float(r['create_time_ms']))
            if start <= t < end:
                result.append({'a':str(r['id']),'T':t,'p':r['price'],'q':r['amount'],'m':r['side']=='sell'})
        if len(rows)<1000:break
    else:raise ValueError('Окно Gate превышает лимит страниц')
    if len({r['a'] for r in result}) != len(result):raise ValueError('Gate вернул повторы между страницами')
    result.sort(key=lambda r:(r['T'],int(r['a'])))
    return result

@lru_cache(maxsize=512)
def contract_multiplier(symbol):
    base,_=split_symbol(symbol)
    req=Request('https://api.gateio.ws/api/v4/futures/usdt/contracts/'+base+'_USDT',headers={'User-Agent':'MarketViewer/1.0'})
    with urlopen(req,timeout=20) as response: data=json.load(response)
    value=float(data['quanto_multiplier'])
    if not 0 < value < float('inf'):raise ValueError('Неверный множитель контракта Gate')
    return value

def get_futures_window(symbol,start,end):
    base,_=split_symbol(symbol); multiplier=contract_multiplier(symbol)
    def window(a,b):
        params={'contract':base+'_USDT','from':a//1000,'to':b//1000,'limit':1000}
        req=Request('https://api.gateio.ws/api/v4/futures/usdt/trades?'+urlencode(params),headers={'User-Agent':'MarketViewer/1.0','X-Gate-Size-Decimal':'1'})
        with urlopen(req,timeout=20) as response: rows=json.load(response)
        if not isinstance(rows,list):raise ValueError('Неверный ответ Gate фьючерсы')
        if len(rows)>=1000:
            if b-a<=1000:raise ValueError('Больше 1000 сделок за секунду: окно не считается полным')
            mid=((a+b)//2000)*1000
            return window(a,mid)+window(mid,b)
        output=[]
        for r in rows:
            t=int(float(r['create_time'])*1000)
            if a<=t<b and not r.get('is_internal', False):
                size=float(r['size'])
                output.append({'a':str(r['id']),'T':t,'p':r['price'],'q':str(abs(size)*multiplier),'m':size<0})
        return output
    result=window(start,end)
    if len({r['a'] for r in result})!=len(result):raise ValueError('Gate фьючерсы: повтор сделок')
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
                with _slots:data=get_window(symbol,start,end) if market=='spot' else get_futures_window(symbol,start,end)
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
                print('Gate '+market+':',symbol,str(e),flush=True);time.sleep(12)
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
    threading.Thread(target=worker,args=(key,),daemon=True,name='gate-'+market+'-'+symbol).start()

def data(symbol,step,t0,t1,market='spot'):
    """Возвращает массивы по дням, сумму покрытого времени и признак загрузки."""
    today=day_start();first=t0//DAY_MS*DAY_MS;last=(t1-1)//DAY_MS*DAY_MS
    # Последние 30 дней. Более старые дни явно остаются без покрытия.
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
