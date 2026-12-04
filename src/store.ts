
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { dirname, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { type Book, type Context, type Event, decode, empty, encode } from './contracts/model.js';
import { parseEnvelope, type Command } from './contracts/commands.js';
import { directory, receive, hold, decide } from './depot/inventory.js';
import { cancelDemand, cancelShipment, openDemand, reserve } from './dispatch/allocation.js';
import { close, depart, receipt, recover } from './dispatch/custody.js';
import {
  cancelLoan, closeLoan, closeLoanReturn, departLoan, openLoan, receiveLoan,
  receiveLoanReturn, recoverLoan, returnLoan,
} from './dispatch/loan.js';
import { stockFlow } from './depot/stock-flow.js';
import { reconcile } from './depot/reconcile.js';
import { BusinessError, canonical, check, fingerprint, instant, unexpected, wholeSeconds } from './shared.js';

export interface Acknowledgement {
  revision: number;
  eventFrom: number;
  eventTo: number;
  committedAt: string;
  result: unknown;
}
export interface Outcome {
  duplicate: boolean;
  acknowledgement: Acknowledgement;
}
interface SnapshotRow {
  revision: number;
  state: string;
  digest: string;
}
interface ReceiptRow {
  fingerprint: string;
  response: string;
}
interface EventRow {
  seq: number;
  revision: number;
  kind: string;
  happened_at: string;
  subject: string;
  details: string;
  previous: string;
  digest: string;
}

function transact<T>(db: DatabaseSync, start: 'BEGIN'|'BEGIN IMMEDIATE', work:()=>T): T {
  db.exec(start);
  try {
    const result=work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function execute(context: Context, command: Command): unknown {
  switch (command.type) {
    case 'site.register':
    case 'site.toggle':
    case 'article.register':
      return directory(context,command);
    case 'lot.receive':
      return receive(context,command);
    case 'lot.hold':
      return hold(context,command);
    case 'exception.decide':
      return decide(context,command);
    case 'demand.open':
      return openDemand(context,command);
    case 'demand.cancel':
      return cancelDemand(context,command);
    case 'shipment.reserve':
      return reserve(context,command);
    case 'shipment.depart':
      return depart(context,command);
    case 'shipment.cancel':
      return cancelShipment(context,command);
    case 'shipment.receipt':
      return receipt(context,command);
    case 'shipment.close':
      return close(context,command);
    case 'shipment.recover':
      return recover(context,command);
    case 'loan.open':
      return openLoan(context,command);
    case 'loan.depart':
      return departLoan(context,command);
    case 'loan.cancel':
      return cancelLoan(context,command);
    case 'loan.receipt':
      return receiveLoan(context,command);
    case 'loan.recover':
      return recoverLoan(context,command);
    case 'loan.close':
      return closeLoan(context,command);
    case 'loan.return':
      return returnLoan(context,command);
    case 'loan.return-receipt':
      return receiveLoanReturn(context,command);
    case 'loan.return-close':
      return closeLoanReturn(context,command);
    default:
      return unexpected(command);
  }
}

function decodeEvent(row: EventRow, links: string[]): Event {
  return {
    seq:row.seq,
    revision:row.revision,
    kind:row.kind,
    at:row.happened_at,
    subject:row.subject,
    links,
    details:JSON.parse(row.details),
  };
}

const schema=`
CREATE TABLE IF NOT EXISTS current_book (
  slot INTEGER PRIMARY KEY CHECK(slot=1),
  revision INTEGER NOT NULL,
  state TEXT NOT NULL,
  digest TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS journal (
  seq INTEGER PRIMARY KEY,
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  happened_at TEXT NOT NULL,
  subject TEXT NOT NULL,
  details TEXT NOT NULL,
  previous TEXT NOT NULL,
  digest TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS journal_revision ON journal(revision, seq);
CREATE TABLE IF NOT EXISTS journal_links (
  token TEXT NOT NULL,
  seq INTEGER NOT NULL REFERENCES journal(seq),
  PRIMARY KEY(token, seq)
) WITHOUT ROWID, STRICT;
CREATE INDEX IF NOT EXISTS journal_links_seq ON journal_links(seq, token);
CREATE TABLE IF NOT EXISTS command_receipts (
  key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  revision INTEGER NOT NULL UNIQUE,
  response TEXT NOT NULL
) STRICT;
`;

export class Store {
  private readonly db:DatabaseSync;
  private readonly current:StatementSync;
  private readonly update:StatementSync;
  private readonly previous:StatementSync;
  private readonly add:StatementSync;
  private readonly addLink:StatementSync;
  private readonly links:StatementSync;
  private readonly findReceipt:StatementSync;
  private readonly saveReceipt:StatementSync;

  constructor(path: string, private readonly clock:()=>Date=()=>new Date()) {
    if (path!==':memory:') {
      mkdirSync(dirname(resolve(path)),{recursive:true});
    }
    this.db=new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      transact(this.db,'BEGIN IMMEDIATE',()=>{
        const version=this.db.prepare('PRAGMA user_version').get()!.user_version;
        if (version!==0 && version!==1) {
          throw new Error('不支持的台账结构版本');
        }
        this.db.exec(schema);
        const initial=encode(empty());
        this.db.prepare('INSERT OR IGNORE INTO current_book VALUES(1,0,?,?)')
          .run(canonical(initial),fingerprint(initial));
        this.db.exec('PRAGMA user_version=1');
      });
      this.current=this.db.prepare('SELECT revision,state,digest FROM current_book WHERE slot=1');
      this.update=this.db.prepare('UPDATE current_book SET revision=?,state=?,digest=? WHERE slot=1 AND revision=?');
      this.previous=this.db.prepare('SELECT seq,revision,digest FROM journal ORDER BY seq DESC LIMIT 1');
      this.add=this.db.prepare('INSERT INTO journal VALUES(?,?,?,?,?,?,?,?)');
      this.addLink=this.db.prepare('INSERT INTO journal_links(token,seq) VALUES(?,?)');
      this.links=this.db.prepare('SELECT token FROM journal_links WHERE seq=? ORDER BY token COLLATE BINARY');
      this.findReceipt=this.db.prepare('SELECT fingerprint,response FROM command_receipts WHERE key=?');
      this.saveReceipt=this.db.prepare('INSERT INTO command_receipts VALUES(?,?,?,?)');
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  private load(): Book {
    const row=this.current.get() as unknown as SnapshotRow;
    const book=decode(row.state);
    if (row.digest!==fingerprint(encode(book)) || row.revision!==book.revision) {
      throw new Error('当前台账校验失败');
    }
    return book;
  }

  read<T>(callback: (book:Book)=>T): T {
    return transact(this.db,'BEGIN',()=>callback(this.load()));
  }

  submit(input: unknown): Outcome {
    const envelope=parseEnvelope(input);
    const signature=fingerprint({ifRevision:envelope.ifRevision,command:envelope.command});
    try {
      return transact(this.db,'BEGIN IMMEDIATE',()=>{
        const existed=this.findReceipt.get(envelope.key) as unknown as ReceiptRow | undefined;
        if (existed) {
          check(existed.fingerprint===signature,'IDEMPOTENCY_CONFLICT','相同请求编号已用于其他操作');
          return {duplicate:true,acknowledgement:JSON.parse(existed.response) as Acknowledgement};
        }
        const book=this.load();
        const previousRevision=book.revision;
        check(envelope.ifRevision===null || envelope.ifRevision===previousRevision,'REVISION_CONFLICT',
          '当前台账版本为 '+previousRevision+'，请刷新后再提交');
        const stamp=wholeSeconds(this.clock());
        instant(stamp,'server clock');
        check(book.lastTime===null || book.lastTime<=stamp,'CLOCK_REGRESSED','服务时间回到上次提交之前',503);
        const latest=this.previous.get();
        if ((latest?.seq??0)!==book.events || (latest?.revision??0)!==book.revision) {
          throw new Error('台账与业务流水不一致');
        }
        const revision=previousRevision+1;
        const first=book.events+1;
        let previousHash=String(latest?.digest??'');
        const context:Context={
          book,
          at:stamp,
          emit:(kind,subject,links,details)=>{
            const event:Event={seq:++book.events,revision,kind,at:stamp,subject,
              links:[...new Set([subject,...links])].sort(),details};
            const digest=fingerprint({previous:previousHash,event});
            this.add.run(event.seq,event.revision,event.kind,event.at,event.subject,canonical(event.details),previousHash,digest);
            for (const token of event.links) {
              this.addLink.run(token,event.seq);
            }
            previousHash=digest;
          },
        };
        const result=execute(context,envelope.command);
        if (book.events<first) {
          throw new Error('提交未生成业务流水');
        }
        reconcile(book);
        book.revision=revision;
        book.lastTime=stamp;
        const next=encode(book);
        const updated=this.update.run(revision,canonical(next),fingerprint(next),previousRevision);
        if (updated.changes!==1) {
          throw new Error('台账未按预期推进');
        }
        const acknowledgement:Acknowledgement={revision,eventFrom:first,eventTo:book.events,committedAt:stamp,result};
        this.saveReceipt.run(envelope.key,signature,revision,canonical(acknowledgement));
        return {duplicate:false,acknowledgement};
      });
    } catch (error) {
      // SQLITE_BUSY and SQLITE_LOCKED are retryable before any new request is acknowledged.
      const code=(error as {errcode?:number}).errcode;
      if (typeof code==='number' && [5,6].includes(code & 255)) {
        throw new BusinessError(503,'LEDGER_BUSY','正在提交其他操作，请用相同请求编号重试');
      }
      throw error;
    }
  }

  private asEvent(row:EventRow): Event {
    const links=(this.links.all(row.seq) as unknown as {token:string}[]).map(row=>row.token);
    return decodeEvent(row,links);
  }

  timeline(after:number, limit:number, subject:string|null) {
    return transact(this.db,'BEGIN',()=>{
      const current=this.load();
      const rows=subject===null
        ? this.db.prepare('SELECT * FROM journal WHERE seq>? ORDER BY seq LIMIT ?').all(after,limit+1)
        : this.db.prepare('SELECT j.* FROM journal_links l JOIN journal j ON j.seq=l.seq WHERE l.token=? AND l.seq>? ORDER BY l.seq LIMIT ?')
          .all(subject,after,limit+1);
      const more=rows.length>limit;
      const events=rows.slice(0,limit).map(row=>this.asEvent(row as unknown as EventRow));
      return {revision:current.revision,events,after:events.at(-1)?.seq??after,more};
    });
  }

  stockFlow(lot:string,options:Parameters<typeof stockFlow>[3]) {
    return transact(this.db,'BEGIN',()=>{
      const book=this.load();
      const rows=this.db.prepare('SELECT j.* FROM journal_links l JOIN journal j ON j.seq=l.seq '
        + 'WHERE l.token=? AND j.happened_at<? ORDER BY l.seq').iterate(lot,options.until);
      const store=this;
      function* events() {
        for (const row of rows) {
          yield store.asEvent(row as unknown as EventRow);
        }
      }
      return stockFlow(book,lot,events(),options);
    });
  }

  inspectIntegrity() {
    return transact(this.db,'BEGIN',()=>{
      const checked=this.db.prepare('PRAGMA quick_check').all();
      if (checked.length!==1 || Object.values(checked[0])[0]!=='ok') {
        throw new Error('SQLite 完整性核对失败');
      }
      const book=this.load();
      reconcile(book);
      let previous='';
      let seq=0;
      let revision=0;
      let date: string | null=null;
      for (const raw of this.db.prepare('SELECT * FROM journal ORDER BY seq').iterate()) {
        const row=raw as unknown as EventRow;
        const event=this.asEvent(row);
        if (event.seq!==++seq || row.previous!==previous
          || event.revision<revision || event.revision>revision+1
          || (date!==null && (event.at<date || (event.revision===revision && event.at!==date)))
          || !event.links.includes(event.subject)
          || fingerprint({previous,event})!==row.digest) {
          throw new Error('业务流水校验失败，行 '+event.seq);
        }
        previous=row.digest;
        revision=event.revision;
        date=event.at;
      }
      if (seq!==book.events || revision!==book.revision || date!==book.lastTime) {
        throw new Error('业务流水尾部与当前台账不一致');
      }
      const statements=this.db.prepare('SELECT COUNT(*) AS n,MAX(revision) AS last FROM command_receipts').get()!;
      if (statements.n!==revision || (statements.last??0)!==revision) {
        throw new Error('请求回执与业务流水不一致');
      }
      return {ok:true,events:seq,revision,lastDigest:previous};
    });
  }

  close(): void {
    this.db.close();
  }
}
