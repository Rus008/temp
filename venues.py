"""Проверка торговой пары по публичным спотовым 24ч-тикерам.

Это НЕ данные сделок и НЕ часть профиля. Данные разных API не синхронизированы.
"""
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.request import Request, urlopen

NAMES = {'binance':'Binance','bybit':'Bybit','okx':'OKX','bitget':'Bitget','gate':'Gate','mexc':'MEXC','htx':'HTX','kraken':'Kraken','coinbase':'Coinbase'}

def build(symbol):
    if not re.fullmatch(r'[A-Z0-9]{2,20}USDT',symbol):
        raise ValueError('Нужна пара к USDT, например ADAUSDT')
    base=symbol[:-4]
    return {
      'binance': f'https://data-api.binance.vision/api/v3/ticker/24hr?symbol={symbol}',
      'bybit': f'https://api.bybit.com/v5/market/tickers?category=spot&symbol={symbol}',
      'okx': f'https://www.okx.com/api/v5/market/ticker?instId={base}-USDT',
      'bitget': f'https://api.bitget.com/api/v2/spot/market/tickers?symbol={symbol}',
      'gate': f'https://api.gateio.ws/api/v4/spot/tickers?currency_pair={base}_USDT',
      'mexc': f'https://api.mexc.com/api/v3/ticker/24hr?symbol={symbol}',
      'htx': f'https://api.huobi.pro/market/detail/merged?symbol={symbol.lower()}',
      'kraken': f'https://api.kraken.com/0/public/Ticker?pair={symbol}',
      'coinbase': f'https://api.coinbase.com/api/v3/brokerage/market/products/{base}-USDT',
    }

def normalize(name,raw):
    if name in ('binance','mexc'):
        x=raw; p=x.get('lastPrice'); v=x.get('quoteVolume')
    elif name=='bybit':
        if raw.get('retCode')!=0: raise ValueError('Ответ биржи с ошибкой')
        x=(raw.get('result',{}).get('list') or [None])[0]
        if not x: return None
        p=x.get('lastPrice');v=x.get('turnover24h')
    elif name=='okx':
        if raw.get('code')!='0': return None
        x=(raw.get('data') or [None])[0]
        if not x:return None
        p=x.get('last');v=x.get('volCcy24h')
    elif name=='bitget':
        if raw.get('code')!='00000':return None
        x=(raw.get('data') or [None])[0]
        if not x:return None
        p=x.get('lastPr');v=x.get('quoteVolume')
    elif name=='gate':
        if not isinstance(raw,list) or not raw:return None
        x=raw[0];p=x.get('last');v=x.get('quote_volume')
    elif name=='kraken':
        if raw.get('error'): return None
        rows=list((raw.get('result') or {}).values())
        if len(rows)!=1:return None
        x=rows[0];p=x['c'][0];v=float(x['v'][1])*float(x['p'][1])
    elif name=='coinbase':
        if raw.get('product_id') is None or raw.get('quote_currency_id')!='USDT':return None
        p=raw.get('price');v=raw.get('approximate_quote_24h_volume')
    else:
        if raw.get('status')!='ok':return None
        x=raw.get('tick') or {};p=x.get('close');v=x.get('vol')
    try:
        p,v=float(p),float(v)
        if not (0<p<float('inf') and 0<=v<float('inf')): return None
        return {'price':p,'turnover':v,'approx':name in ('kraken','coinbase')}
    except (ValueError,TypeError):return None

def get_venues(symbol):
    urls=build(symbol)
    def get(item):
        name,url=item
        try:
            req=Request(url,headers={'User-Agent':'MarketViewer/1.0','Accept':'application/json'})
            with urlopen(req,timeout=8) as r: raw=json.load(r)
            values=normalize(name,raw)
            return {'id':name,'name':NAMES[name],**(values or {}),'state':'ok' if values else 'нет данных'}
        except Exception:
            return {'id':name,'name':NAMES[name],'state':'недоступно'}
    with ThreadPoolExecutor(max_workers=len(urls)) as pool:
        result=list(pool.map(get,urls.items()))
    return {'symbol':symbol,'market':'spot','updated':int(time.time()*1000),'venues':result}
