import { digestHex, utf8Bytes } from "../intake/digest.js";
import { reassemblePieces, verifyCard } from "./cards.js";
import { releaseIdentity } from "./splitting.js";

// The split register is the handover desk's ledger for one card-based
// delivery. It records which cards have actually arrived, refuses cards from
// another revision, keeps the reading position through gaps, and reconstructs
// the original sign byte for byte once every card is present.

export class SplitRegister {
  constructor(document) {
    this.document = document;
    this.releaseId = document.releaseId;
    this.name = document.bundle.name;
    this.roots = document.manifest.roots;
    this.splits = document.manifest.splits;
    this.arrived = new Map();
    for (const card of document.cards ?? []) {
      this.arrived.set(card.id, structuredClone(card));
    }
    this.cursor = null;
  }

  cardIndex() {
    const index = new Map();
    for (const split of this.splits) {
      for (const card of split.cards) {
        index.set(card.id, { manifest: card, split });
      }
    }
    return index;
  }

  findCard(cardId) {
    for (const split of this.splits) {
      const manifest = split.cards.find(item => item.id === cardId);
      if (manifest) {
        return { manifest, split };
      }
    }
    return null;
  }

  async expectIdentity() {
    const expected = await releaseIdentity(this.name, this.roots, this.splits);
    if (expected !== this.releaseId) {
      throw new Error("Delivery identity does not match its splitting manifest");
    }
  }

  isComplete() {
    return this.splits.every(split =>
      split.cards.every(card => this.arrived.has(card.id)));
  }

  arrivedSequences(split) {
    return split.cards
      .filter(card => this.arrived.has(card.id))
      .map(card => card.sequence);
  }

  missingSequences(split) {
    return split.cards
      .filter(card => !this.arrived.has(card.id))
      .map(card => card.sequence);
  }

  // Loads one supplement card. A card from another revision of the same page
  // (different text digest or release identity) is rejected, never merged.
  async applySupplement(supplement) {
    if (!supplement || typeof supplement !== "object") {
      throw new Error("Supplement is not readable");
    }
    if (supplement.releaseId !== this.releaseId) {
      throw new Error("Card belongs to another delivery and cannot join this release");
    }
    const found = this.findCard(supplement.id);
    if (!found) {
      throw new Error("This card is not part of the delivery");
    }
    if (supplement.textDigest !== found.manifest.textDigest) {
      throw new Error("Card revision does not match this release");
    }
    if (supplement.pieceDigest !== found.manifest.pieceDigest) {
      throw new Error("Card digest fails verification");
    }
    if (await digestHex(supplement.piece) !== supplement.pieceDigest) {
      throw new Error("Card content fails verification");
    }
    const code = verifyCard(supplement, found.manifest);
    if (code) {
      throw new Error("Card verification refused: " + code);
    }
    const already = this.arrived.has(supplement.id);
    this.arrived.set(supplement.id, {
      id: found.manifest.id,
      releaseId: this.releaseId,
      entry: found.manifest.entry,
      sequence: found.manifest.sequence,
      cardCount: found.manifest.cardCount,
      piece: supplement.piece,
      bytes: found.manifest.bytes,
      textDigest: found.manifest.textDigest,
      pieceDigest: found.manifest.pieceDigest
    });
    return { id: supplement.id, entry: found.manifest.entry, sequence: found.manifest.sequence, already };
  }

  arrivedCards(split) {
    return split.cards
      .filter(card => this.arrived.has(card.id))
      .map(card => this.arrived.get(card.id));
  }

  // Reconstructs a sign from the cards that have arrived. The result is only
  // the full original when every card is present.
  reconstruct(split) {
    const cards = this.arrivedCards(split);
    const text = reassemblePieces(cards);
    return {
      entry: split.entry,
      text,
      bytes: utf8Bytes(text).length,
      complete: this.missingSequences(split).length === 0,
      arrived: this.arrivedSequences(split),
      missing: this.missingSequences(split),
      cardCount: split.cardCount
    };
  }

  // Returns the byte-identical original text for every split sign once the
  // delivery is complete; used to save the full original document.
  fullTextByEntry() {
    if (!this.isComplete()) {
      throw new Error("Cards are still missing; the full original is not available");
    }
    const result = new Map();
    for (const split of this.splits) {
      result.set(split.entry, this.reconstruct(split).text);
    }
    return result;
  }

  overview() {
    return this.splits.map(split => ({
      entry: split.entry,
      payload: split.payload,
      cardCount: split.cardCount,
      arrived: this.arrivedSequences(split),
      missing: this.missingSequences(split),
      complete: this.missingSequences(split).length === 0
    }));
  }
}
