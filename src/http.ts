
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { manifest } from './dispatch/manifest.js';
import { forecast } from './dispatch/forecast.js';
import { depotBoard } from './dispatch/priority-board.js';
import { availability, view, type View } from './depot/queries.js';
import { BusinessError, check, count, id, instant, wholeSeconds } from './shared.js';
import { Store } from './store.js';

const maxBytes=128*1024;

function reply(res:ServerResponse,status:number,value:unknown,revision?:number) {
  const body=JSON.stringify(value);
  res.statusCode=status;
  res.setHeader('Content-Type','application/json; charset=utf-8');
  res.setHeader('Content-Length',Buffer.byteLength(body));
  res.setHeader('Cache-Control','no-store');
  if (revision!==undefined) {
    res.setHeader('ETag','"book-'+revision+'"');
  }
  res.end(body);
}

async function body(req:IncomingMessage): Promise<unknown> {
  const contentType=req.headers['content-type'];
  check(contentType?.split(';',1)[0].trim().toLowerCase()==='application/json',
    'UNSUPPORTED_MEDIA','提交时需要 application/json',415);
  const length=req.headers['content-length'];
  if (length && Number(length)>maxBytes) {
    req.resume();
    throw new BusinessError(413,'PAYLOAD_TOO_LARGE','请求体超过 128 KiB');
  }
  const chunks:Buffer[]=[];
  let total=0;
  for await (const chunk of req.iterator({destroyOnReturn:false}) as AsyncIterable<Buffer>) {
    total+=chunk.length;
    if (total>maxBytes) {
      req.resume();
      throw new BusinessError(413,'PAYLOAD_TOO_LARGE','请求体超过 128 KiB');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8'));
  } catch {
    throw new BusinessError(400,'INVALID_JSON','无法读取提交的 JSON');
  }
}

class Query {
  constructor(private readonly query:URLSearchParams) {}

  take(name:string): string|null {
    const all=this.query.getAll(name);
    check(all.length<=1,'INVALID_QUERY','查询参数重复 '+name,400);
    this.query.delete(name);
    return all[0]??null;
  }

  key(name:string,optional:false):string;
  key(name:string,optional:true):string|null;
  key(name:string,optional:boolean):string|null {
    const value=this.take(name);
    return value===null && optional ? null : id(value,name);
  }

  time(name:string,alternative?:string):string {
    return instant(this.take(name)??alternative,name);
  }

  number(name:string,fallback:number,min:number,max:number):number {
    const value=this.take(name);
    if (value===null) {
      return fallback;
    }
    check(/^\d+$/.test(value),'INVALID_QUERY','查询参数须为非负整数 '+name,400);
    return count(Number(value),name,min,max);
  }

  end(): void {
    check(this.query.size===0,'INVALID_QUERY','无法识别的查询参数 '+[...this.query.keys()].join('、'),400);
  }
}

function page(store:Store,res:ServerResponse,input:View,query:Query) {
  query.end();
  const data=store.read(book=>({revision:book.revision,value:view(book,input)}));
  reply(res,200,data,data.revision);
}

function parameters(req:IncomingMessage) {
  const raw=req.url??'/';
  check(raw.startsWith('/') && !raw.startsWith('//'),'INVALID_PATH','请求路径无效',400);
  const parts=raw.split('?',1)[0].split('/');
  check(!parts.some(piece=>piece==='.' || piece==='..' || /%|\\/u.test(piece)),
    'INVALID_PATH','路径中请输入原始业务编号',400);
  const url=new URL(raw,'http://relief.internal');
  return {path:url.pathname,query:new Query(url.searchParams)};
}

async function route(store:Store,req:IncomingMessage,res:ServerResponse,clock:()=>Date) {
  const {path,query}=parameters(req);
  if (path==='/api/commands') {
    if (req.method!=='POST') {
      res.setHeader('Allow','POST');
      check(false,'METHOD_NOT_ALLOWED','此路径仅接受 POST',405);
    }
    query.end();
    const result=store.submit(await body(req));
    reply(res,result.duplicate?200:201,result,result.acknowledgement.revision);
    return;
  }
  if (req.method!=='GET') {
    res.setHeader('Allow','GET');
    check(false,'METHOD_NOT_ALLOWED','此路径仅接受 GET',405);
  }
  if (path==='/' || path==='/health' || path==='/healthz') {
    query.end();
    reply(res,200,store.read(book=>({service:'relief-depot',revision:book.revision,status:'ready'})));
    return;
  }
  if (path==='/api/directory') {
    page(store,res,{kind:'directory'},query);
    return;
  }
  if (path==='/api/inventory') {
    page(store,res,{kind:'inventory',depot:query.key('depot',true),article:query.key('article',true)},query);
    return;
  }
  if (path==='/api/ledger') {
    page(store,res,{kind:'ledger',depot:query.key('depot',true)},query);
    return;
  }
  if (path==='/api/timeline') {
    const after=query.number('after',0,0,Number.MAX_SAFE_INTEGER);
    const limit=query.number('limit',50,1,200);
    const subject=query.key('subject',true);
    query.end();
    const result=store.timeline(after,limit,subject);
    reply(res,200,result,result.revision);
    return;
  }
  if (path==='/api/integrity') {
    query.end();
    const result=store.inspectIntegrity();
    reply(res,200,result,result.revision);
    return;
  }
  if (path==='/api/availability') {
    const depot=query.key('depot',false);
    const demand=query.key('demand',false);
    const arrival=query.time('arrival');
    query.end();
    const data=store.read(book=>({revision:book.revision,value:availability(book,depot,demand,arrival)}));
    reply(res,200,data,data.revision);
    return;
  }
  if (path==='/api/stock-flow') {
    const lot=query.key('lot',false);
    const from=query.time('from');
    const until=query.time('until');
    const after=query.number('after',0,0,Number.MAX_SAFE_INTEGER);
    const limit=query.number('limit',50,1,200);
    query.end();
    const flow=store.stockFlow(lot,{from,until,after,limit});
    reply(res,200,flow,flow.revision);
    return;
  }
  if (path==='/api/forecast') {
    const depots=(query.take('depots')??'').split(',').map(value=>id(value,'depot'));
    check(depots.length<=24,'INVALID_QUERY','一次最多查询 24 个仓库',400);
    const at=query.time('at',wholeSeconds(clock()));
    const horizon=query.time('horizon');
    const leadSeconds=query.number('leadSeconds',3600,1,604800);
    query.end();
    const data=store.read(book=>({revision:book.revision,value:forecast(book,{depots,at,horizon,leadSeconds})}));
    reply(res,200,data,data.revision);
    return;
  }
  if (path==='/api/depot-board') {
    const depot=query.key('depot',false);
    const at=query.time('at',wholeSeconds(clock()));
    const until=query.time('until');
    query.end();
    const data=store.read(book=>({revision:book.revision,value:depotBoard(book,depot,at,until)}));
    reply(res,200,data,data.revision);
    return;
  }
  const manifestPath=path.match(/^\/api\/shipments\/([^/]+)\/manifest$/);
  if (manifestPath) {
    const shipment=id(manifestPath[1],'发运');
    query.end();
    const data=store.read(book=>({revision:book.revision,value:manifest(book,shipment)}));
    reply(res,200,data,data.revision);
    return;
  }
  const match=path.match(/^\/api\/(lots|demands|shipments|exceptions|boards|loans)\/([^/]+)$/);
  check(match,'NOT_FOUND','没有此访问入口',404);
  const code=id(match[2],'编号');
  switch (match[1]) {
    case 'lots':
      page(store,res,{kind:'lot',lot:code},query);
      return;
    case 'demands':
      page(store,res,{kind:'demand',demand:code},query);
      return;
    case 'shipments':
      page(store,res,{kind:'shipment',shipment:code},query);
      return;
    case 'exceptions':
      page(store,res,{kind:'exception',exception:code},query);
      return;
    case 'loans':
      page(store,res,{kind:'loan',loan:code},query);
      return;
    case 'boards': {
      const at=query.time('at',wholeSeconds(clock()));
      const through=query.time('through');
      page(store,res,{kind:'board',site:code,at,through},query);
      return;
    }
  }
}

export function application(store:Store,options:{clock?:()=>Date; log?:(error:unknown)=>void}={}):Server {
  const clock=options.clock??(()=>new Date());
  const log=options.log??(error=>console.error(error));
  const server=createServer((req,res)=>{
    void route(store,req,res,clock).catch(error=>{
      if (res.destroyed || res.writableEnded) {
        return;
      }
      if (error instanceof BusinessError) {
        reply(res,error.status,{error:error.code,message:error.message});
      } else {
        log(error);
        reply(res,500,{error:'INTERNAL_ERROR',message:'服务无法完成本次操作'});
      }
    });
  });
  server.requestTimeout=15_000;
  server.headersTimeout=10_000;
  server.keepAliveTimeout=5000;
  return server;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  const path=process.env.RELIEF_DATABASE??'data/relief.sqlite';
  const port=count(Number(process.env.PORT??3100),'PORT',1,65535);
  const host=process.env.HOST??'127.0.0.1';
  const store=new Store(path);
  const server=application(store);
  server.once('error',error=>{
    console.error(error);
    store.close();
    process.exitCode=1;
  });
  server.listen(port,host,()=>console.log('Depot API listening on '+host+':'+port));
  const shutdown=()=>server.close(()=>store.close());
  process.once('SIGINT',shutdown);
  process.once('SIGTERM',shutdown);
}
