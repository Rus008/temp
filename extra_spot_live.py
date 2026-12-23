"""Сделки Kraken и Coinbase Spot из публичного REST за последние 30 UTC-суток.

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

def db_path(symbol,step,day,market='kraken'):
    directory=os.path.join(CACHE,'live-direct-'+market+('-v2' if market=='okx_fut' else ''),symbol);os.makedirs(directory,exist_ok=True)
    return os.path.join(directory,f'{day}-{step:g}.sqlite3')

_request_guard=threading.Lock()
_last_request=0.0

def _get(url,params):
    global _last_request
    # Один общий интервал между запросами Kraken и Coinbase; избегаем лавины воркеров.
    with _request_guard:
        wait=1.1-(time.monotonic()-_last_request)
        if wait>0: time.sleep(wait)
        req=Request(url+'?'+urlencode(params),headers={'User-Agent':'MarketViewer/1.0','Cache-Control':'no-cache'})
        try:
            with urlopen(req,timeout=20) as response:return json.load(response)
        finally: _last_request=time.monotonic()

def get_window(symbol,start,end,market='kraken'):
    base,_=split_symbol(symbol)
    if market=='kraken': return get_kraken(symbol,start,end)
    if market=='coinbase': return get_coinbase(base,start,end)
    if market=='mexc': return get_mexc(symbol,start,end)
    if market=='binance_fut': return get_binance_futures(symbol,start,end)
    if market in ('okx_spot','okx_fut'): return get_okx(base,start,end,market)
    raise ValueError('Неизвестный источник')

def get_kraken(symbol,start,end):
    from decimal import Decimal
    cursor=str(start*1000000);seen=set();result=[]
    for _ in range(10000):
        data=_get('https://api.kraken.com/0/public/Trades',{'pair':symbol,'since':cursor,'count':1000})
        if data.get('error'):raise ValueError('Kraken: '+', '.join(data['error']))
        payload=data.get('result',{}); keys=[k for k in payload if k!='last']
        if len(keys)!=1 or not isinstance(payload.get(keys[0]),list):raise ValueError('Неверный ответ Kraken')
        rows=payload[keys[0]]; last=payload.get('last'); beyond=False
        for r in rows:
            if len(r)<7 or r[3] not in ('b','s'):raise ValueError('Неверная сделка Kraken')
            t=int(Decimal(str(r[2]))*1000); ident=str(r[6])
            if t>=end: beyond=True
            if ident not in seen and start<=t<end:
                result.append({'a':ident,'T':t,'p':r[0],'q':r[1],'m':r[3]=='s'})
            seen.add(ident)
        if beyond or len(rows)<1000:break
        if not last or int(last)<=int(cursor):raise ValueError('Kraken: курсор не продвигается')
        cursor=last
    else: raise ValueError('Kraken: превышено число страниц')
    result.sort(key=lambda r:(r['T'],int(r['a'])))
    return result

def get_coinbase(base,start,end):
    import datetime as dt
    product=base+'-USDT'
    def window(a,b):
        payload=_get('https://api.coinbase.com/api/v3/brokerage/market/products/'+product+'/ticker',{'limit':1000,'start':a//1000,'end':b//1000})
        rows=payload.get('trades')
        if not isinstance(rows,list):raise ValueError('Coinbase: неверный ответ')
        if len(rows)>=1000:
            if b-a<=1000:raise ValueError('Coinbase: больше 1000 сделок за секунду, полнота не подтверждена')
            mid=(a+b)//2000*1000
            return window(a,mid)+window(mid,b)
        out=[]
        for x in rows:
            if x.get('product_id')!=product or x.get('side') not in ('BUY','SELL'):raise ValueError('Coinbase: неверная сделка')
            t=int(dt.datetime.fromisoformat(x['time'].replace('Z','+00:00')).timestamp()*1000)
            if a<=t<b:
                # Coinbase публикует сторону maker; m=True означает продажу taker.
                out.append({'a':str(x['trade_id']),'T':t,'p':x['price'],'q':x['size'],'m':x['side']=='BUY'})
        return out
    result=window(start,end)
    if len({x['a'] for x in result})!=len(result):raise ValueError('Coinbase: повтор сделки')
    result.sort(key=lambda r:(r['T'],int(r['a'])))
    return result

def get_okx(base,start,end,market):
    from decimal import Decimal
    product=base+'-USDT'+('-SWAP' if market=='okx_fut' else '')
    multiplier=Decimal('1')
    if market=='okx_fut':
        instruments=_get('https://www.okx.com/api/v5/public/instruments',{'instType':'SWAP','instId':product})
        rows=instruments.get('data') or []
        if instruments.get('code')!='0' or len(rows)!=1 or rows[0].get('instId')!=product or rows[0].get('ctType')!='linear' or rows[0].get('ctValCcy')!=base or rows[0].get('settleCcy')!='USDT':
            raise ValueError('OKX: не удалось проверить USDT контракт')
        multiplier=Decimal(rows[0]['ctVal'])*Decimal(rows[0]['ctMult'])
        if not multiplier.is_finite() or multiplier<=0:raise ValueError('OKX: неверный размер контракта')
    result=[];seen=set();cursor=None
    for _ in range(10000):
        params={'instId':product,'limit':100}
        if cursor is None: params.update(type='2',after=end)
        else: params.update(type='1',after=cursor)
        data=_get('https://www.okx.com/api/v5/market/history-trades',params)
        if data.get('code')!='0' or not isinstance(data.get('data'),list):raise ValueError('OKX: неверный ответ сделок')
        rows=data['data']
        if not rows:break
        oldest=None; ids=[]
        for r in rows:
            t=int(r['ts']);ident=int(r['tradeId']);ids.append(ident)
            if r.get('instId')!=product or r.get('side') not in ('buy','sell') or ident in seen:
                raise ValueError('OKX: неверная или повторная сделка')
            if cursor is not None and ident>=int(cursor): raise ValueError('OKX: курсор не продвигается')
            seen.add(ident);oldest=t if oldest is None else min(oldest,t)
            if start<=t<end:
                qty=Decimal(r['sz'])*multiplier
                result.append({'a':str(ident),'T':t,'p':r['px'],'q':str(qty),'m':r['side']=='sell'})
        if oldest<start or len(rows)<100:break
        new_cursor=min(ids)
        if cursor is not None and new_cursor>=int(cursor):raise ValueError('OKX: курсор не продвигается')
        cursor=str(new_cursor)
    else:raise ValueError('OKX: превышен лимит страниц')
    result.sort(key=lambda r:(r['T'],int(r['a'])))
    return result

def get_mexc(symbol,start,end):
    """Закрытые минуты; сверяем объём сделок с опубликованной свечой."""
    import math
    if start%60000 or end%60000 or end<=start: raise ValueError('MEXC: нужны целые минуты')
    def window(a,b):
        payload=_get('https://api.mexc.com/api/v3/aggTrades',{'symbol':symbol,'startTime':a,'endTime':b-1,'limit':1000})
        if not isinstance(payload,list): raise ValueError('MEXC: неверный ответ aggTrades')
        if len(payload)>=1000:
            if b-a<=1000:raise ValueError('MEXC: переполнена секунда; идентификаторы отсутствуют')
            mid=(a+b)//2000*1000
            return window(a,mid)+window(mid,b)
        out=[]
        for r in payload:
            t=int(r['T']);price=float(r['p']);qty=float(r['q']);maker=r.get('m')
            if not isinstance(maker,bool) or not math.isfinite(price*qty) or price<=0 or qty<0: raise ValueError('MEXC: неверная сделка')
            if a<=t<b: out.append({'a':'0','T':t,'p':r['p'],'q':r['q'],'m':maker})
        return out
    result=window(start,end)
    candles=_get('https://api.mexc.com/api/v3/klines',{'symbol':symbol,'interval':'1m','startTime':start,'endTime':end-1,'limit':1000})
    if not isinstance(candles,list):raise ValueError('MEXC: не удалось проверить объём свечей')
    expected={int(r[0]):float(r[7]) for r in candles if start<=int(r[0])<end}
    wanted=set(range(start,end,60000))
    if set(expected)!=wanted: raise ValueError('MEXC: нет свечей для проверки покрытия')
    total={t:0.0 for t in wanted}
    for r in result: total[r['T']//60000*60000]+=float(r['p'])*float(r['q'])
    for t,amount in expected.items():
        if not math.isfinite(amount) or amount<0 or abs(total[t]-amount)>max(.02,amount*.001):
            raise ValueError('MEXC: сделки не совпадают с объёмом свечи; интервал не подтверждён')
    result.sort(key=lambda r:r['T'])
    for i,r in enumerate(result):r['a']=str(i+1)
    return result


def get_binance_futures(symbol,start,end):
    """aggTrades USDT-M: дробим полные окна и сверяем все минуты с kline.

    При насыщенной миллисекунде отказываемся от покрытия; пустой ответ без
    подтверждающей свечи не доказывает отсутствие торгов.
    """
    import math
    if start%60000 or end%60000 or end<=start or end-start>600000:
        raise ValueError('Binance Futures: нужен интервал до 10 целых минут')
    split_symbol(symbol)
    def window(a,b):
        payload=_get('https://fapi.binance.com/fapi/v1/aggTrades',
                     {'symbol':symbol,'startTime':a,'endTime':b-1,'limit':1000})
        if not isinstance(payload,list):raise ValueError('Binance Futures: неверный ответ сделок')
        if len(payload)>=1000:
            if b-a<=1:raise ValueError('Binance Futures: переполненная миллисекунда')
            mid=(a+b)//2
            return window(a,mid)+window(mid,b)
        out=[]
        for x in payload:
            try: t=int(x['T']); p=float(x['p']); q=float(x['q']); ident=int(x['a']); maker=x['m']
            except (KeyError,ValueError,TypeError) as e:raise ValueError('Binance Futures: неверная сделка') from e
            if not a<=t<b or ident<0 or not isinstance(maker,bool) or not math.isfinite(p*q) or p<=0 or q<=0:
                raise ValueError('Binance Futures: неверные границы или поля сделки')
            out.append({'a':str(ident),'T':t,'p':p,'q':q,'m':maker})
        return out
    rows=window(start,end)
    if len({x['a'] for x in rows})!=len(rows):raise ValueError('Binance Futures: повторный идентификатор')
    candles=_get('https://fapi.binance.com/fapi/v1/klines',{'symbol':symbol,'interval':'1m','startTime':start,'endTime':end-1,'limit':1000})
    if not isinstance(candles,list):raise ValueError('Binance Futures: нет контрольных свечей')
    wanted=set(range(start,end,60000));expected={}
    for c in candles:
        try:
            t=int(c[0]);values=[float(c[i]) for i in (5,7,9,10)]
        except (ValueError,TypeError,IndexError) as e:raise ValueError('Binance Futures: неверная свеча') from e
        if t in expected or t not in wanted or any(not math.isfinite(v) or v<0 for v in values):
            raise ValueError('Binance Futures: неверное время или значения свечи')
        expected[t]=values
    if set(expected)!=wanted:raise ValueError('Binance Futures: нет свечей для проверки покрытия')
    totals={t:[0.,0.,0.,0.] for t in wanted}
    for x in rows:
        b=totals[x['T']//60000*60000];q=x['q'];v=x['p']*q
        b[0]+=q;b[1]+=v
        if not x['m']:b[2]+=q;b[3]+=v
    for t,exp in expected.items():
        if any(not math.isclose(a,b,rel_tol=1e-4,abs_tol=1e-6) for a,b in zip(totals[t],exp)):
            raise ValueError('Binance Futures: объём сделок не совпал со свечой')
    rows.sort(key=lambda x:(x['T'],int(x['a'])))
    return rows

def boundary(day):
    return min(day+DAY_MS, int(time.time()*1000)//60000*60000)

def progress(symbol,step,day,market='kraken'):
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
                # MEXC rounds time to seconds; same-second grouping is not millisecond "hits".
                # Keep buys/sells, but never label these rows as large hits.
                if market=='mexc': buckets=[(m,p,code%2,value) for m,p,code,value in buckets]
                with closing(connect(db_path(symbol,step,day,market))) as db, db:
                    # Другой процесс мог уже заполнить это окно — не суммируем его повторно.
                    state=db.execute('SELECT covered FROM state WHERE id=1').fetchone()
                    if (state[0] if state else day)!=start:continue
                    db.executemany('INSERT INTO bins VALUES(?,?,?,?) ON CONFLICT(minute,price,code) DO UPDATE SET value=value+excluded.value',buckets)
                    db.execute('INSERT OR REPLACE INTO state VALUES(1,NULL,?,?)',(end,'[]'))
                with _guard:
                    if key in _workers: _workers[key]['error'] = False
                time.sleep(.3)
            except Exception as e:
                with _guard:
                    if key in _workers: _workers[key]['error'] = True
                print('Spot '+market+':',symbol,str(e),flush=True);time.sleep(12)
    finally:
        with _guard:_workers.pop(key,None)

def ensure(symbol,step,days,market='kraken'):
    split_symbol(symbol)
    if not symbol.endswith('USDT') or not days:return
    key=(symbol,step,market)
    with _guard:
        if key in _workers:
            for day,target in days.items(): _workers[key]['days'][day]=max(target,_workers[key]['days'].get(day,day))
            _workers[key]['used']=time.monotonic();return
        _workers[key]={'days':dict(days),'used':time.monotonic()}
    threading.Thread(target=worker,args=(key,),daemon=True,name='direct-'+market+'-'+symbol).start()

def data(symbol,step,t0,t1,market='kraken'):
    """Возвращает массивы по дням, сумму покрытого времени и признак загрузки."""
    today=day_start();first=t0//DAY_MS*DAY_MS;last=(t1-1)//DAY_MS*DAY_MS
    # Последние 30 дней. Более старые дни явно остаются без покрытия.
    recent_only = market in ('mexc','okx_spot','okx_fut','binance_fut')
    oldest=today-(MAX_DAYS-1)*DAY_MS
    days=list(range(max(first,oldest),min(last,today)+1,DAY_MS))
    # Старый проверенный кэш сохраняется после полуночи без REST-догрузки.
    targets={day:min(day+DAY_MS,-(-min(t1,day+DAY_MS)//60000)*60000) for day in days if not recent_only or day==today}
    ensure(symbol,step,targets,market)
    prices=[];codes=[];values=[];covered_ms=0;pending=False;live_until=None
    for day in days:
        path=db_path(symbol,step,day,market);start=max(t0,day);end=min(t1,day+DAY_MS)
        if not os.path.exists(path):
            pending |= day in targets and start < min(end,boundary(day));continue
        with closing(connect(path)) as db:
            state=db.execute('SELECT covered FROM state WHERE id=1').fetchone()
            covered=state[0] if state else day
            stop=min(end,covered)
            covered_ms += max(0,stop-start)
            pending |= day in targets and stop < min(end,boundary(day))
            if day==today:live_until=covered
            if stop<=start:continue
            rows=db.execute('SELECT price,code,SUM(value) FROM bins WHERE minute>=? AND minute<? GROUP BY price,code',
                            (start//60000,-(-stop//60000))).fetchall()
        prices.extend(x[0] for x in rows);codes.extend(x[1] for x in rows);values.extend(x[2] for x in rows)
    return (np.asarray(prices,np.int64),np.asarray(codes,np.uint8),np.asarray(values,np.float64),covered_ms,live_until,pending)


def has_error(symbol,step,market):
    with _guard:
        return bool(_workers.get((symbol,step,market),{}).get('error'))
