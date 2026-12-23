"""Буфер публичных сделок HTX; данные проходят свечную сверку в htx_recent."""
import gzip,json,threading,time
import engine

_lock=threading.Lock();_streams={};MAX_ROWS=100000;TTL=300

class Buffer:
 def __init__(self,market):self.market=market;self.rows={};self.start=0;self.bad=False
 def reset(self,now):self.rows={};self.bad=False;self.start=(int(now)//60000+1)*60000
 def ingest(self,message,channel):
  if message.get('ch')!=channel:return
  values=message.get('tick',{}).get('data')
  if not isinstance(values,list):self.bad=True;return
  for x in values:
   try:
    ident=str(x.get('trade-id',x.get('tradeId')) if self.market=='htx_spot' else x['id']);t=int(x['ts'])
    if not ident.isdigit() or t<=0:raise ValueError()
   except (KeyError,TypeError,ValueError):self.bad=True;return
   if t<self.start:continue
   if self.market=='htx_spot':x={**x,'trade-id':int(ident)}
   prior=self.rows.get(ident)
   if prior is not None and prior!=x:self.bad=True;return
   self.rows[ident]=x
   if len(self.rows)>MAX_ROWS:self.bad=True;return
 def snapshot(self):return [] if self.bad else list(self.rows.values())

def start(symbol,market):
 engine.split_symbol(symbol)
 if market not in ('htx_spot','htx_fut'):raise ValueError('Неверный рынок HTX')
 key=(symbol,market)
 with _lock:
  state=_streams.get(key)
  if state:state['expires']=time.monotonic()+TTL;return
  if len(_streams)>=8:return
  state={'expires':time.monotonic()+TTL,'buffer':Buffer(market)};_streams[key]=state
 threading.Thread(target=_run,args=(symbol,market,state),daemon=True,name='htx-trades-'+symbol).start()
 threading.Thread(target=_validate,args=(symbol,market,state),daemon=True,name='htx-check-'+symbol).start()

def snapshot(symbol,market):
 with _lock:
  state=_streams.get((symbol,market))
  return state['buffer'].snapshot() if state else []

def snapshot_info(symbol,market):
 with _lock:
  state=_streams.get((symbol,market))
  return (state['buffer'].snapshot(),state['buffer'].start) if state else ([],0)

def _run(symbol,market,state):
 base,_=engine.split_symbol(symbol)
 url='wss://api.huobi.pro/ws' if market=='htx_spot' else 'wss://api.hbdm.com/linear-swap-ws'
 channel='market.'+(symbol.lower() if market=='htx_spot' else base+'-USDT')+'.trade.detail'
 try:
  import websocket
  while time.monotonic()<state['expires']:
   ws=None
   try:
    ws=websocket.create_connection(url,timeout=5)
    ws.send(json.dumps({'sub':channel,'id':'trades'}))
    with _lock:state['buffer'].reset(time.time()*1000)
    while time.monotonic()<state['expires']:
     try:raw=ws.recv()
     except websocket.WebSocketTimeoutException:continue
     if not raw:break
     try:message=json.loads(gzip.decompress(raw) if isinstance(raw,bytes) else raw)
     except (ValueError,TypeError,OSError):break
     if 'ping' in message:ws.send(json.dumps({'pong':message['ping']}));continue
     if message.get('status')=='error':break
     with _lock:
      state['buffer'].ingest(message,channel)
      if state['buffer'].bad:break
   except Exception as err:print(f'HTX WS {market} {symbol}: {err}',flush=True)
   finally:
    if ws:
     try:ws.close()
     except Exception:pass
   with _lock:state['buffer'].reset(time.time()*1000)
   time.sleep(5)
 finally:
  with _lock:
   if _streams.get((symbol,market)) is state:del _streams[(symbol,market)]

def _validate(symbol,market,state):
 while time.monotonic()<state['expires']:
  time.sleep(30)
  if time.monotonic()>=state['expires']:break
  try:
   import htx_recent,verified_minutes
   verified_minutes.store(market,symbol,htx_recent._cached_snapshot(symbol,market))
  except Exception as err:print(f'HTX проверка минут {market} {symbol}: {err}',flush=True)
