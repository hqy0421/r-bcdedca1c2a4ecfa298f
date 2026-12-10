import { Catalog } from "../topology/catalog.js";
import { assessRoots, reviewQueue, summarizeReview } from "../review/assess.js";
import { groupIncidents, impactOfEntry } from "../review/incidents.js";
import { HoldRegister } from "../review/holds.js";
import { readPosition } from "../review/reader.js";
import {
  assembleRelease,
  cardSupplement,
  partialRelease,
  releaseText
} from "../distribution/package.js";
import {
  parseSupplement,
  receiptSummary,
  receivePartial,
  receiveRelease
} from "../distribution/receipt.js";
import { compareDelivery } from "../distribution/compare.js";
import { packingRows, planRelease } from "../distribution/plan.js";
import { InventoryView } from "./inventory.js";
import { Journal } from "./journal.js";
import { ReceiptReader } from "./receipt-reader.js";

export class ReceivingDesk {
  constructor(clock) {
    this.journal = new Journal(clock);
    this.catalog = null;
    this.review = null;
    this.holds = new HoldRegister();
    this.selection = new Set();
    this.inventory = new InventoryView();
    this.queue = [];
    this.receipt = null;
    this.receiptReader = new ReceiptReader();
    this.cursor = null;
  }

  open(text) {
    const catalog = new Catalog(text);
    const holds = new HoldRegister();
    const review = assessRoots(catalog, holds.reasons);
    const queue = reviewQueue(catalog, review, holds.reasons);
    this.catalog = catalog;
    this.review = review;
    this.holds = holds;
    this.queue = queue;
    this.selection = new Set();
    this.inventory = new InventoryView();
    this.setCursor(catalog.shipment.roots[0].id, "root");
    this.journal.append(
      "received",
      catalog.shipment.name,
      catalog.inspections.length + " declared entries"
    );
  }

  requireOpen() {
    if (!this.catalog) {
      throw new Error("Receive a shipment first");
    }
  }

  summary() {
    this.requireOpen();
    return summarizeReview(this.catalog, this.review, this.queue);
  }

  incidents() {
    this.requireOpen();
    return groupIncidents(this.catalog, this.review);
  }

  detail(position) {
    this.requireOpen();
    const row = this.queue[position];
    if (!row) {
      throw new Error("No such receiving line");
    }
    return {
      row,
      declared: this.catalog.shipment.entries[position],
      impact: row.id ? impactOfEntry(this.catalog, this.review, row.id) : null
    };
  }

  updateHold(id, note, release = false) {
    this.requireOpen();
    const previous = this.review;
    if (release) {
      this.holds.clear(id);
    } else if (!this.holds.place(this.catalog, id, note)) {
      return;
    }
    this.review = assessRoots(this.catalog, this.holds.reasons);
    this.queue = reviewQueue(this.catalog, this.review, this.holds.reasons);
    const impact = this.holds.impact(previous, this.review);
    const current = this.review.roots.get(this.cursor.rootId);
    if (!current.trace.visits.some(visit => visit.key === this.cursor.key)) {
      this.setCursor(this.cursor.rootId, "root");
    }
    this.journal.append(
      release ? "cleared" : "held",
      id,
      release ? "Manual hold lifted" : this.holds.reasons.get(id),
      impact
    );
  }

  setCursor(rootId, key) {
    this.requireOpen();
    const assessment = this.review.roots.get(rootId);
    if (!assessment?.trace.visits.some(visit => visit.key === key)) {
      throw new Error("Position does not belong to this front door");
    }
    this.cursor = { rootId, key, page: 0 };
  }

  reader() {
    const { rootId, key, page } = this.cursor;
    return readPosition(this.catalog, this.review.roots.get(rootId), key, page);
  }

  select(id, enabled) {
    this.requireOpen();
    this.catalog.root(id);
    if (enabled) {
      this.selection.add(id);
    } else {
      this.selection.delete(id);
    }
  }

  plan() {
    this.requireOpen();
    return planRelease(this.catalog, this.review, this.selection);
  }

  // Splitting desk preview for an arbitrary set of doors without touching the
  // current packing selection. Used by the inspection report.
  splittingPreview(ids) {
    this.requireOpen();
    return planRelease(this.catalog, this.review, ids).splitting;
  }

  packing() {
    return packingRows(this.catalog, this.plan());
  }

  async dispatch() {
    this.requireOpen();
    const delivery = await assembleRelease(this.catalog, this.review, this.selection);
    const text = releaseText(delivery);
    const receipt = await receiveRelease(text);
    this.receipt = receipt;
    this.lastRelease = delivery;
    this.receiptReader.attach(receipt);
    this.journal.append("packed", receipt.catalog.shipment.name, receipt.plan.roots.join(", "));
    return text;
  }

  // Builds a partial delivery that opens at the handover desk while the named
  // cards are still missing. Returns the sealed text and remembers the full
  // release so the missing supplements can be drawn from the original order.
  async dispatchPartial(missingCardIds) {
    this.requireOpen();
    const delivery = await assembleRelease(this.catalog, this.review, this.selection);
    const partial = partialRelease(delivery, missingCardIds);
    const text = releaseText(partial);
    const receipt = await receivePartial(text);
    this.receipt = receipt;
    this.lastRelease = delivery;
    this.receiptReader.attach(receipt);
    this.journal.append(
      "packed-partial",
      receipt.catalog.shipment.name,
      missingCardIds.length + " cards held back"
    );
    return text;
  }

  missingCards() {
    if (!this.lastRelease) {
      return [];
    }
    const arrived = new Set(this.receipt?.register?.arrived.keys() ?? []);
    return this.lastRelease.cards
      .filter(card => !arrived.has(card.id))
      .map(card => ({ id: card.id, entry: card.entry, sequence: card.sequence, cardCount: card.cardCount }));
  }

  supplementText(cardIdValue) {
    if (!this.lastRelease) {
      throw new Error("Pack a delivery before drawing a card supplement");
    }
    return releaseText(cardSupplement(this.lastRelease, cardIdValue));
  }

  async receive(text) {
    const receipt = await receiveRelease(text);
    this.receipt = receipt;
    this.lastRelease = null;
    this.receiptReader.attach(receipt);
    this.journal.append("checked", receipt.catalog.shipment.name, receipt.plan.bytes + " decoded bytes");
  }

  async receivePartialDelivery(text) {
    const receipt = await receivePartial(text);
    this.receipt = receipt;
    this.lastRelease = null;
    this.receiptReader.attach(receipt);
    this.journal.append(
      "checked-partial",
      receipt.catalog.shipment.name,
      receipt.arrivedCount + " of " + receipt.cardCount + " cards present"
    );
  }

  // Applies one supplement card drawn from the original delivery order. After
  // the last missing card arrives, the partial receipt is promoted to a fully
  // verified delivery and the complete original can be saved.
  async applyCardSupplement(text) {
    if (!this.receipt?.partial) {
      throw new Error("Open a partial delivery before applying a card");
    }
    const document = parseSupplement(text);
    if (document.releaseId !== this.receipt.register.releaseId) {
      throw new Error("Card belongs to another delivery and cannot join this release");
    }
    const result = await this.receipt.register.applySupplement(document.card);
    this.receiptReader.syncCursor();
    this.journal.append(
      "card-applied",
      result.entry,
      "card " + result.sequence + (result.already ? " already present" : " loaded")
    );
    if (this.receipt.register.isComplete()) {
      const full = releaseText(this.promotedRelease());
      const verified = await receiveRelease(full);
      this.receipt = verified;
      this.receiptReader.attach(verified);
      this.journal.append("completed", verified.catalog.shipment.name, "all cards verified");
    }
    return result;
  }

  promotedRelease() {
    const register = this.receipt.register;
    const release = {
      format: "assetgate-release/1",
      releaseId: register.releaseId,
      manifest: structuredClone(this.receipt.manifest),
      cards: [],
      bundle: structuredClone(this.receipt.bundle)
    };
    for (const split of register.splits) {
      for (const card of split.cards) {
        release.cards.push(structuredClone(register.arrived.get(card.id)));
      }
    }
    return release;
  }

  // The byte-identical original text of every split sign, available once the
  // delivery is complete. Used to save the full original document.
  completeOriginalText() {
    if (!this.receipt || this.receipt.partial) {
      throw new Error("The complete original is available after every card arrives");
    }
    const byEntry = this.receipt.register.fullTextByEntry();
    const shipment = this.receipt.catalog.shipment;
    const lines = [];
    for (const entry of shipment.entries) {
      if (byEntry.has(entry.id)) {
        lines.push(byEntry.get(entry.id));
      }
    }
    return lines.join("");
  }

  handover() {
    if (!this.receipt) {
      return null;
    }
    return {
      summary: receiptSummary(this.receipt),
      comparison: this.catalog ?
        compareDelivery(this.receipt, this.catalog, this.review, this.holds.reasons) : null
    };
  }
}
