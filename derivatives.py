"""Публичные OI-измерения и опубликованные ликвидации, не прогнозы."""
import json, math, time, threading
from urllib.parse import urlencode
from urllib.request import urlopen, Request
from urllib.error import HTTPError, URLError
import engine

_cache = {}; _lock = threading.Lock()

def _request(url, params):
    req=Request(url+'?'+urlencode(params),headers={'User-Agent':'MarketViewer/1.0','X-Gate-Size-Decimal':'1'})
    try:
        with urlopen(req,timeout=15) as f: return json.load(f)
    except HTTPError as e: raise ValueError(f'Биржа вернула HTTP {e.code}') from e
    except (URLError,TimeoutError) as e: raise ValueError('Нет ответа от биржи') from e

def _cached(key, func, ttl=30):
    with _lock:
        value=_cache.get(key)
        if value and time.monotonic()-value[0]<ttl: return value[1]
    value=func()
    with _lock: _cache[key]=(time.monotonic(),value)
    return value

def oi_history(symbol, source, tf):
    engine.split_symbol(symbol)
    if source not in ('bitget','bybit','gate','okx') or tf not in (1,5,15,60,240,1440): raise ValueError('Неверные параметры OI')
    interval={1:5,5:5,15:15,60:60,240:240,1440:1440}[tf]
    def load():
        truncated=False
        if source=='bitget':
            periods={5:'5m',15:'15m',60:'1h',240:'4h',1440:'1d'}
            raw=_request('https://api.bitget.com/api/v3/market/open-interest-history',{'symbol':symbol,'period':periods[interval]})
            if raw.get('code')!='00000': raise ValueError('Bitget: '+str(raw.get('msg','ошибка OI')))
            rows=raw.get('data',{}).get('list')
            def convert(x): return int(x['timestamp']),float(x['oneSideOpenInterest'])
        elif source=='okx':
            periods={5:'5m',15:'15m',60:'1H',240:'4H',1440:'1Dutc'}
            base,_=engine.split_symbol(symbol)
            inst=base+'-USDT-SWAP'
            params={'instId':inst,'period':periods[interval],'limit':100}
            rows=[]; seen=set(); cursor=None
            # До 15 страниц по 100 точек; биржа хранит до 1440 интервалов.
            for _ in range(15):
                if cursor is not None:
                    params['end']=cursor
                    time.sleep(.3)  # 10 запросов за 2 секунды на инструмент/IP
                try:
                    raw=_request('https://www.okx.com/api/v5/rubik/stat/contracts/open-interest-history',params)
                except ValueError:
                    if not rows: raise
                    truncated=True
                    break
                if raw.get('code')!='0' or not isinstance(raw.get('data'),list):
                    raise ValueError('OKX: неверный ответ истории OI')
                page=raw['data']
                if not page: break
                for item in page:
                    if not isinstance(item,list) or len(item)<4:
                        raise ValueError('OKX: неверная точка OI')
                    t=int(item[0])
                    if t in seen or (cursor is not None and t>=int(cursor)):
                        raise ValueError('OKX: повтор или неверный курсор истории OI')
                    seen.add(t); rows.append(item)
                next_cursor=str(min(int(item[0]) for item in page))
                if cursor is not None and int(next_cursor)>=int(cursor):
                    raise ValueError('OKX: курсор OI не продвинулся')
                cursor=next_cursor
                if len(page)<100: break
            # В ответе [timestamp, contracts, crypto, USD]. Считаем метку
            # началом интервала и консервативно используем только после его закрытия.
            def convert(x): return int(x[0])+interval*60000,float(x[2])
        elif source=='gate':
            periods={5:'5m',15:'15m',60:'1h',240:'4h',1440:'1d'}
            base,_ = engine.split_symbol(symbol)
            contract=base+'_USDT'
            meta=_request('https://api.gateio.ws/api/v4/futures/usdt/contracts/'+contract,{})
            multiplier=float(meta['quanto_multiplier'])
            if not math.isfinite(multiplier) or multiplier<=0: raise ValueError('Неверный множитель Gate')
            rows=_request('https://api.gateio.ws/api/v4/futures/usdt/contract_stats',{'contract':contract,'interval':periods[interval],'limit':200})
            # contract_stats open_interest sums long and short; normalize to one side.
            def convert(x): return int(x['time'])*1000,float(x['open_interest'])*multiplier/2
        else:
            periods={5:'5min',15:'15min',60:'1h',240:'4h',1440:'1d'}
            raw=_request('https://api.bybit.com/v5/market/open-interest',{'category':'linear','symbol':symbol,'intervalTime':periods[interval],'limit':200})
            if raw.get('retCode')!=0: raise ValueError('Bybit: '+str(raw.get('retMsg','ошибка OI')))
            res=raw.get('result',{})
            if res.get('symbol')!=symbol or res.get('category')!='linear': raise ValueError('Неверный рынок OI Bybit')
            rows=res.get('list')
            def convert(x): return int(x['timestamp']), float(x['singleOpenInterest']) if x.get('singleOpenInterest') else float(x['openInterest'])/2
        if not isinstance(rows,list): raise ValueError('Неверный формат OI')
        points={}
        for x in rows:
            if source=='bitget' and x.get('symbol') != symbol: raise ValueError('Неверный символ OI')
            t,v=convert(x)
            if t<=0 or not math.isfinite(v) or v<0 or t in points: raise ValueError('Неверные точки OI')
            points[t]=v
        return {'symbol':symbol,'source':source,'interval':interval*60000,'points':[[t,points[t]] for t in sorted(points)],'updated':int(time.time()*1000),'unit':'base','basis':'one-side','truncated':truncated}
    return _cached(('oi',symbol,source,interval),load)

def liquidations(symbol, source='bitget'):
    base,_=engine.split_symbol(symbol)
    if source not in ('bitget','htx','gate'):
        raise ValueError('Неизвестный источник ликвидаций')
    def load():
        if source=='gate':
            inst=base+'_USDT'
            meta=_request('https://api.gateio.ws/api/v4/futures/usdt/contracts/'+inst,{})
            if meta.get('name')!=inst or meta.get('type')!='direct':raise ValueError('Gate: неподтверждённый контракт')
            multiplier=float(meta['quanto_multiplier'])
            if not math.isfinite(multiplier) or multiplier<=0:raise ValueError('Gate: неверный размер контракта')
            rows=_request('https://api.gateio.ws/api/v4/futures/usdt/liq_orders',{'contract':inst,'limit':100})
            if not isinstance(rows,list):raise ValueError('Gate: неверный ответ ликвидаций')
            out=[]
            for x in rows:
                size=float(x['size']); price=float(x['fill_price']); t=int(x['time'])*1000
                if x.get('contract')!=inst or not all(math.isfinite(v) for v in (size,price)) or size==0 or price<=0 or t<=0:raise ValueError('Gate: некорректное событие')
                out.append({'t':t,'side':'long' if size>0 else 'short','price':price,'notional':abs(size)*multiplier*price})
            out.sort(key=lambda x:x['t'],reverse=True)
            return {'symbol':symbol,'source':'Gate USDT Futures','events':out,'updated':int(time.time()*1000),'hasMore':len(rows)>=100,'priceKind':'fill_estimate'}
        if source=='htx':
            now=int(time.time()*1000); start=now-2*60*60*1000
            contract=base+'-USDT'
            url='https://api.hbdm.com/linear-swap-api/v3/swap_liquidation_orders'
            params={'contract':contract,'trade_type':0,'start_time':start,'end_time':now,'direct':'prev'}
            events=[]; seen={}; cursor=None; truncated=False; has_more=True
            for page_number in range(5):
                if cursor is not None:params['from_id']=cursor
                try:raw=_request(url,dict(params))
                except ValueError:
                    if not page_number:raise
                    truncated=True;break
                if raw.get('code')!=200 or not isinstance(raw.get('data'),list):
                    if not page_number:raise ValueError('HTX: '+str(raw.get('msg','ошибка ликвидаций')))
                    truncated=True;break
                page=raw['data']
                if not page:has_more=False;break
                page_ids=[]
                for x in page:
                    if x.get('contract_code')!=contract or x.get('business_type')!='swap' or x.get('direction') not in ('buy','sell') or x.get('offset')!='close':
                        raise ValueError('HTX: неверный контракт или сторона ликвидации')
                    ident=int(x['query_id']);t=int(x['created_at']);price=float(x['price']);notional=float(x['trade_turnover'])
                    if ident<=0 or not (start<=t<=now) or not all(math.isfinite(v) and v>=0 for v in (price,notional)):
                        raise ValueError('HTX: неверная запись ликвидации')
                    if cursor is not None and ident>cursor:raise ValueError('HTX: неверный курсор ликвидаций')
                    page_ids.append(ident)
                    fingerprint=(t,price,notional,x['direction'])
                    if ident in seen:
                        if seen[ident]!=fingerprint:raise ValueError('HTX: противоречивый повтор ликвидации')
                        continue
                    seen[ident]=fingerprint
                    events.append({'t':t,'side':'long' if x['direction']=='sell' else 'short',
                                   'price':price,'notional':notional})
                next_cursor=min(page_ids)
                if cursor is not None and next_cursor>=cursor:
                    truncated=True;break
                cursor=next_cursor
            events.sort(key=lambda x:x['t'],reverse=True)
            return {'symbol':symbol,'source':'HTX USDT Swap','events':events,'updated':now,
                    'hasMore':has_more,'truncated':truncated,'windowFrom':start,'windowTo':now,'priceKind':'bankruptcy'}
        raw=_request('https://api.bitget.com/api/v3/market/liquidations',{'category':'USDT-FUTURES','symbol':symbol,'limit':100})
        if raw.get('code')!='00000':raise ValueError('Bitget: '+str(raw.get('msg','ошибка ликвидаций')))
        data=raw.get('data',{});rows=data.get('list')
        if not isinstance(rows,list):raise ValueError('Неверный ответ Bitget')
        out=[]
        for x in rows:
            if x.get('symbol')!=symbol or x.get('side') not in ('buy','sell'): raise ValueError('Неверные данные ликвидации')
            price,amount,t=float(x['price']),float(x['amount']),int(x['ts'])
            if not all(math.isfinite(y) and y>=0 for y in (price,amount)) or t<=0:raise ValueError('Неверный размер ликвидации')
            out.append({'t':t,'side':'long' if x['side']=='buy' else 'short','price':price,'amount':amount,'notional':price*amount})
        out.sort(key=lambda x:x['t'],reverse=True)
        return {'symbol':symbol,'source':'Bitget USDT Futures','events':out,'updated':int(time.time()*1000),'hasMore':bool(data.get('cursor'))}
    return _cached(('liquidations',source,symbol),load,30)
