/**
 * A TEST-ONLY reference model of the perpetual-stock rules of D-064 (docs/features/3b-items-and-stock.md section 4), written
 * independently of the SQL in migration 20261203000000_items_and_stock and in exact BigInt arithmetic:
 * quantities in THOUSANDTHS, values in hundredths of a rupee ("cents" here). The database tests replay the movements the
 * database recorded through this model and require the same positions, layers and issue values, and the property test
 * feeds random sequences to both.
 *
 * The rules (all PROVISIONAL, not CA-verified):
 *  - an issue is valued at posting time, in posting order;
 *  - weighted average: value x quantity issued / quantity on hand, rounded half up to the paisa; FIFO: the oldest layers,
 *    each partly used layer at its own cost (half up), a fully used layer at its whole remaining value;
 *  - an issue of the WHOLE quantity on hand takes the whole position value (never below zero);
 *  - not_allowed: an issue above the quantity on hand throws `kg_negative_stock`; allowed: the short part is costed at the
 *    last known unit cost (the most recent purchase or adjustment-in with a value; zero when there is none);
 *  - a reversal posts the mirror movement at the ORIGINAL value; a reversed issue returns to stock as a new FIFO layer.
 */

export type MovementType = "purchase" | "sale" | "adjustment" | "reversal";

export interface ModelMovement {
  id: string;
  item: string;
  type: MovementType;
  qtyIn: bigint;
  qtyOut: bigint;
  centsIn: bigint;
  centsOut: bigint;
  reverses: string | null;
}

export interface ModelPosition {
  qty: bigint;
  cents: bigint;
  lastQty: bigint;
  lastCents: bigint;
}

export interface ModelLayer {
  source: string;
  qtyIn: bigint;
  qtyLeft: bigint;
  centsLeft: bigint;
}

/** value x part / whole rounded HALF UP, in exact integers; zero unless all three are positive. */
export function scaledCents(valueCents: bigint, part: bigint, whole: bigint): bigint {
  if (valueCents <= 0n || part <= 0n || whole <= 0n) return 0n;
  return (2n * valueCents * part + whole) / (2n * whole);
}

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const greatest = (a: bigint, b: bigint): bigint => (a > b ? a : b);

export class StockModel {
  readonly positions = new Map<string, ModelPosition>();
  readonly layers = new Map<string, ModelLayer[]>();
  readonly movements: ModelMovement[] = [];

  constructor(
    readonly fifo: boolean,
    readonly allowNegative: boolean,
  ) {}

  /** An independent copy (used to ask "would this operation be refused?" without changing this model). */
  clone(): StockModel {
    const copy = new StockModel(this.fifo, this.allowNegative);
    for (const [item, pos] of this.positions) copy.positions.set(item, { ...pos });
    for (const [item, list] of this.layers)
      copy.layers.set(
        item,
        list.map((l) => ({ ...l })),
      );
    copy.movements.push(...this.movements);
    return copy;
  }

  position(item: string): ModelPosition {
    let found = this.positions.get(item);
    if (!found) {
      found = { qty: 0n, cents: 0n, lastQty: 0n, lastCents: 0n };
      this.positions.set(item, found);
    }
    return found;
  }

  layersOf(item: string): ModelLayer[] {
    let found = this.layers.get(item);
    if (!found) {
      found = [];
      this.layers.set(item, found);
    }
    return found;
  }

  /** A quantity comes in at a total value (purchase, adjustment-in, or the mirror of a reversed issue). */
  receive(
    id: string,
    item: string,
    type: MovementType,
    qty: bigint,
    cents: bigint,
    reverses: string | null,
  ): ModelMovement {
    const pos = this.position(item);
    if (this.fifo) {
      const cover = least(greatest(-pos.qty, 0n), qty);
      const layerQty = qty - cover;
      if (layerQty > 0n) {
        this.layersOf(item).push({
          source: id,
          qtyIn: layerQty,
          qtyLeft: layerQty,
          centsLeft: cents - scaledCents(cents, cover, qty),
        });
      }
    }
    pos.qty += qty;
    pos.cents += cents;
    if ((type === "purchase" || type === "adjustment") && cents > 0n) {
      pos.lastQty = qty;
      pos.lastCents = cents;
    }
    const movement: ModelMovement = { id, item, type, qtyIn: qty, qtyOut: 0n, centsIn: cents, centsOut: 0n, reverses };
    this.movements.push(movement);
    return movement;
  }

  /** Consume the oldest layers; returns the value of what was consumed. */
  private take(item: string, qty: bigint): bigint {
    let need = qty;
    let consumed = 0n;
    for (const layer of this.layersOf(item)) {
      if (need <= 0n) break;
      if (layer.qtyLeft <= 0n) continue;
      const taken = least(layer.qtyLeft, need);
      const piece =
        taken === layer.qtyLeft
          ? layer.centsLeft
          : least(scaledCents(layer.centsLeft, taken, layer.qtyLeft), layer.centsLeft);
      layer.qtyLeft -= taken;
      layer.centsLeft -= piece;
      consumed += piece;
      need -= taken;
    }
    return consumed;
  }

  private clearLayers(item: string): void {
    for (const layer of this.layersOf(item)) {
      layer.qtyLeft = 0n;
      layer.centsLeft = 0n;
    }
  }

  /**
   * A quantity goes out. A sale or an adjustment-out is COSTED; the mirror of a reversed receipt (`reverses` set) goes out
   * at exactly `fixedCents`. Returns the value that left the stock.
   */
  issue(
    id: string,
    item: string,
    type: MovementType,
    qty: bigint,
    reverses: string | null,
    fixedCents: bigint | null,
  ): bigint {
    const pos = this.position(item);
    const onHand = greatest(pos.qty, 0n);
    if (qty > onHand && !this.allowNegative) throw new Error("kg_negative_stock");
    const part = least(qty, onHand);
    const short = qty - part;
    let out: bigint;
    if (reverses !== null) {
      out = fixedCents ?? 0n;
      if (this.fifo && part > 0n) {
        if (part === pos.qty) {
          this.clearLayers(item);
        } else {
          let need = part;
          const own = this.layersOf(item).find((l) => l.source === reverses && l.qtyLeft > 0n);
          if (own) {
            const taken = least(own.qtyLeft, need);
            const piece =
              taken === own.qtyLeft
                ? own.centsLeft
                : least(scaledCents(own.centsLeft, taken, own.qtyLeft), own.centsLeft);
            own.qtyLeft -= taken;
            own.centsLeft -= piece;
            need -= taken;
          }
          if (need > 0n) this.take(item, need);
        }
      }
    } else {
      let issued = 0n;
      if (part > 0n) {
        if (part === pos.qty) {
          issued = greatest(pos.cents, 0n);
          if (this.fifo) this.clearLayers(item);
        } else if (this.fifo) {
          issued = this.take(item, part);
        } else {
          issued = least(scaledCents(pos.cents, part, pos.qty), greatest(pos.cents, 0n));
        }
      }
      if (short > 0n && pos.lastQty > 0n) issued += scaledCents(pos.lastCents, short, pos.lastQty);
      out = issued;
    }
    pos.qty -= qty;
    pos.cents -= out;
    this.movements.push({ id, item, type, qtyIn: 0n, qtyOut: qty, centsIn: 0n, centsOut: out, reverses });
    return out;
  }

  /** The sum of every movement value of an item (what the Inventory ledger must hold for it). */
  ledgerCents(item?: string): bigint {
    let sum = 0n;
    for (const m of this.movements) if (item === undefined || m.item === item) sum += m.centsIn - m.centsOut;
    return sum;
  }
}

/** "1234.50" -> 123450n ; "-0.05" -> -5n (exact, two decimals at most). */
export function centsOf(text: string): bigint {
  const match = /^(-)?([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(text.trim());
  if (!match) throw new Error(`not an amount: ${text}`);
  const magnitude = BigInt(match[2] ?? "0") * 100n + BigInt((match[3] ?? "").padEnd(2, "0") || "0");
  return match[1] ? -magnitude : magnitude;
}

/** "10.500" -> 10500n ; "-2" -> -2000n (exact, three decimals at most). */
export function milliOf(text: string): bigint {
  const match = /^(-)?([0-9]+)(?:\.([0-9]{1,3}))?$/.exec(text.trim());
  if (!match) throw new Error(`not a quantity: ${text}`);
  const magnitude = BigInt(match[2] ?? "0") * 1000n + BigInt((match[3] ?? "").padEnd(3, "0") || "0");
  return match[1] ? -magnitude : magnitude;
}

/** 123450n -> "1234.50" ; -5n -> "-0.05". */
export function centsText(cents: bigint): string {
  const negative = cents < 0n;
  const magnitude = negative ? -cents : cents;
  return `${negative ? "-" : ""}${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, "0")}`;
}

/** 10500n -> "10.500". */
export function milliText(milli: bigint): string {
  const negative = milli < 0n;
  const magnitude = negative ? -milli : milli;
  return `${negative ? "-" : ""}${magnitude / 1000n}.${(magnitude % 1000n).toString().padStart(3, "0")}`;
}
