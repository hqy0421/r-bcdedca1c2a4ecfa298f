import { readPosition } from "../review/reader.js";

// Reads a verified delivery. For a partial delivery it keeps working through
// missing cards: delivered cards open in order, gaps are reported as blocked
// reading positions, and the current reading point survives until the
// supplement arrives.
export class ReceiptReader {
  constructor() {
    this.receipt = null;
    this.cursor = null;
  }

  attach(receipt) {
    const previous = this.cursor;
    this.receipt = receipt;
    const assessment = receipt.review.roots.get(receipt.plan.roots[0]);
    const fallback = { rootId: receipt.plan.roots[0], key: "root", page: 0 };
    if (previous && assessment?.trace.visits.some(visit => visit.key === previous.key) &&
      receipt.review.roots.has(previous.rootId)) {
      this.cursor = { ...previous };
    } else {
      this.cursor = fallback;
    }
  }

  // Re-points the cursor at an existing position after a supplement changes
  // what material is available, without losing the reading point.
  syncCursor() {
    if (!this.receipt || !this.cursor) {
      return;
    }
    const assessment = this.receipt.review.roots.get(this.cursor.rootId);
    if (!assessment?.trace.visits.some(visit => visit.key === this.cursor.key)) {
      this.cursor = { rootId: this.receipt.plan.roots[0], key: "root", page: 0 };
    }
  }

  get selection() {
    return this.cursor && { ...this.cursor };
  }

  splitAt(rootId, key) {
    if (!this.receipt?.register) {
      return null;
    }
    const assessment = this.receipt.review.roots.get(rootId);
    const visit = assessment?.trace.visits.find(item => item.key === key);
    if (!visit) {
      return null;
    }
    return this.receipt.register.splits.find(split => split.entry === visit.target) ?? null;
  }

  go(rootId, key) {
    if (!this.receipt) {
      throw new Error("Verify a delivery before opening its material");
    }
    const assessment = this.receipt.review.roots.get(rootId);
    if (!assessment?.trace.visits.some(visit => visit.key === key)) {
      throw new Error("Position was not delivered under this front door");
    }
    this.cursor = { rootId, key, page: 0 };
  }

  setPage(page) {
    if (!this.cursor || !Number.isSafeInteger(page) || page < 0) {
      throw new Error("Invalid delivery text page");
    }
    this.cursor.page = page;
  }

  activeTrace() {
    const rootId = this.cursor?.rootId;
    return this.receipt?.review.roots.get(rootId)?.trace ?? null;
  }

  open() {
    if (!this.cursor) {
      return null;
    }
    const { rootId, key, page } = this.cursor;
    const { catalog, review, register, partial } = this.receipt;
    const split = this.splitAt(rootId, key);
    if (!split) {
      return readPosition(catalog, review.roots.get(rootId), key, page);
    }
    const assessment = review.roots.get(rootId);
    const visit = assessment.trace.visits.find(item => item.key === key);
    const common = {
      key: visit.key,
      id: visit.target,
      path: visit.chain,
      root: rootId
    };
    const state = register.reconstruct(split);
    if (state.complete) {
      // Full delivery (or a completed one): show the reassembled original via
      // the normal reader, preserving its paging behaviour.
      const view = readPosition(catalog, review.roots.get(rootId), key, page);
      view.cardState = { mode: "complete", ...state };
      return view;
    }
    const cards = split.cards.map(card => ({
      id: card.id,
      sequence: card.sequence,
      arrived: register.arrived.has(card.id),
      text: register.arrived.get(card.id)?.piece ?? null
    }));
    return {
      ...common,
      mode: "cards",
      title: catalog.inspections[visit.position].title,
      measured: split.totalBytes,
      cardState: { mode: "partial", ...state },
      cards
    };
  }
}
