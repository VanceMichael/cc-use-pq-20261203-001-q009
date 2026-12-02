
export const destinations = ['general', 'shelter', 'clinic'] as const;
export type Destination = typeof destinations[number];
export type HeldState = 'held' | 'available';
export type Refusal = 'damaged' | 'expired' | 'wrong-label';
export type Resolution = 'release' | 'dispose';
export type DispatchStatus = 'loading' | 'transit' | 'closed' | 'cancelled';
export type DemandStatus = 'open' | 'cancelled' | 'fulfilled';
export type ContainerKind = 'food' | 'drinking-water' | 'shelter-supply';

export interface Site {
  id: string;
  label: string;
  kind: 'depot' | 'distribution';
  destination: Destination;
  enabled: boolean;
}

export interface Article {
  id: string;
  label: string;
  kind: ContainerKind;
  minimumSecondsAtDelivery: number;
  unit: string;
}

export interface Lot {
  id: string;
  article: string;
  depot: string;
  donatedBy: string;
  allowed: Destination[];
  expiresAt: string;
  arrivedAt: string;
  total: number;
  available: number;
  held: number;
  reserved: number;
  transit: number;
  delivered: number;
  disposed: number;
  lost: number;
}

export interface DemandLine {
  id: string;
  article: string;
  requested: number;
  committed: number;
  delivered: number;
}

export interface Demand {
  id: string;
  destination: string;
  due: string;
  raisedAt: string;
  notes: string;
  status: DemandStatus;
  lines: DemandLine[];
}

export interface ShipmentLine {
  id: string;
  demandLine: string;
  lot: string;
  quantity: number;
  accepted: number;
  refused: number;
  missing: number;
  recovered: number;
}

export interface Shipment {
  id: string;
  demand: string;
  depot: string;
  destination: string;
  plannedArrival: string;
  createdAt: string;
  departedAt: string | null;
  closedAt: string | null;
  loadLabel: string | null;
  carrier: string | null;
  status: DispatchStatus;
  lines: ShipmentLine[];
}

export interface Exception {
  id: string;
  lot: string;
  shipment: string | null;
  line: string | null;
  openedAt: string;
  origin: 'depot-intake' | 'depot-inspection' | 'receipt' | 'recovered';
  reason: string;
  total: number;
  remaining: number;
  released: number;
  disposed: number;
  closedAt: string | null;
}

export interface ReceiptLine {
  line: string;
  accepted: number;
  refused: number;
  missing: number;
  reason: Refusal | null;
}

export interface Receipt {
  id: string;
  shipment: string;
  receiver: string;
  recordedAt: string;
  lines: ReceiptLine[];
}

export interface Book {
  version: 1;
  revision: number;
  events: number;
  lastTime: string | null;
  sites: Map<string, Site>;
  articles: Map<string, Article>;
  lots: Map<string, Lot>;
  demands: Map<string, Demand>;
  shipments: Map<string, Shipment>;
  exceptions: Map<string, Exception>;
  receipts: Map<string, Receipt>;
}

export interface Event {
  seq: number;
  revision: number;
  kind: string;
  at: string;
  subject: string;
  links: string[];
  details: unknown;
}

export interface Context {
  book: Book;
  at: string;
  emit(kind: string, subject: string, links: string[], details: unknown): void;
}

export function empty(): Book {
  return {
    version: 1, revision: 0, events: 0, lastTime: null,
    sites: new Map(),
    articles: new Map(),
    lots: new Map(),
    demands: new Map(),
    shipments: new Map(),
    exceptions: new Map(),
    receipts: new Map(),
  };
}

type BookFields = Omit<Book, 'version' | 'revision' | 'events' | 'lastTime'>;
type EntryType<T> = T extends Map<string, infer Value> ? Value : never;
type Serialized = Pick<Book, 'version' | 'revision' | 'events' | 'lastTime'>
  & { [K in keyof BookFields]: [string, EntryType<BookFields[K]>][] };

function sorted<T>(source: Map<string, T>): [string, T][] {
  return [...source].sort(([a], [b]) => a.localeCompare(b, 'en'));
}

export function encode(book: Book): Serialized {
  return {
    version: 1,
    revision: book.revision,
    events: book.events,
    lastTime: book.lastTime,
    sites: sorted(book.sites),
    articles: sorted(book.articles),
    lots: sorted(book.lots),
    demands: sorted(book.demands),
    shipments: sorted(book.shipments),
    exceptions: sorted(book.exceptions),
    receipts: sorted(book.receipts),
  };
}

export function decode(source: string): Book {
  const data = JSON.parse(source) as Serialized;
  if (data.version !== 1) {
    throw new Error('不支持的台账版本');
  }
  return {
    version: data.version,
    revision: data.revision,
    events: data.events,
    lastTime: data.lastTime,
    sites: new Map(data.sites),
    articles: new Map(data.articles),
    lots: new Map(data.lots),
    demands: new Map(data.demands),
    shipments: new Map(data.shipments),
    exceptions: new Map(data.exceptions),
    receipts: new Map(data.receipts),
  };
}
