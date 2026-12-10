import { inspectEnvelope } from "../intake/envelope.js";
import { planRelease } from "./plan.js";
import { cardId } from "./cards.js";
import { buildSplitManifest, releaseIdentity } from "./splitting.js";

function copyRows(rows, positions) {
  return positions.map(position => structuredClone(rows[position]));
}

// A release keeps the closed bundle (so an intact delivery still verifies and
// reads exactly as before) and adds a sealed splitting manifest describing the
// long signs as individually loadable cards, each with its own digest.
export async function assembleRelease(catalog, review, selection) {
  const plan = planRelease(catalog, review, selection);
  if (!plan.ready) {
    const first = plan.refused[0];
    const reason = first ? first.root + " / " + first.key + " / " + first.code : "empty selection";
    throw new Error("Packing stopped: " + reason);
  }
  const source = catalog.shipment;
  const bundle = {
    format: source.format,
    name: source.name,
    roots: plan.roots.map(id => structuredClone(catalog.root(id))),
    entries: copyRows(source.entries, plan.entries),
    payloads: copyRows(source.payloads, plan.payloads)
  };
  inspectEnvelope(bundle);
  const splitManifest = await buildSplitManifest(catalog, plan);
  const releaseId = await releaseIdentity(source.name, plan.roots, splitManifest);
  const cards = [];
  for (const split of splitManifest) {
    for (const card of split.cards) {
      cards.push({
        id: cardId(card.entry, card.sequence),
        releaseId,
        entry: card.entry,
        sequence: card.sequence,
        cardCount: card.cardCount,
        piece: card.piece,
        bytes: card.bytes,
        textDigest: card.textDigest,
        pieceDigest: card.pieceDigest
      });
    }
  }
  return {
    format: "assetgate-release/1",
    releaseId,
    manifest: {
      roots: plan.roots,
      entries: bundle.entries.map(row => row.id),
      payloads: bundle.payloads.map(row => row.name),
      decodedBytes: plan.bytes,
      splits: splitManifest.map(({ payloadPosition, ...split }) => ({
        ...split,
        cards: split.cards.map(card => ({
          id: cardId(card.entry, card.sequence),
          entry: card.entry,
          sequence: card.sequence,
          cardCount: card.cardCount,
          bytes: card.bytes,
          textDigest: card.textDigest,
          pieceDigest: card.pieceDigest
        }))
      }))
    },
    cards,
    bundle
  };
}

export function releaseText(release) {
  return JSON.stringify(release);
}

// Produces the partial delivery the handover desk can open while one or more
// cards are still in transit. The closed bundle and full manifest stay intact
// so reading positions and the gap are both known; only the absent cards are
// withheld from the card list.
export function partialRelease(release, missingCardIds) {
  const missing = new Set(missingCardIds);
  const known = new Set(release.cards.map(card => card.id));
  for (const id of missing) {
    if (!known.has(id)) {
      throw new Error("Unknown card: " + id);
    }
  }
  const copy = structuredClone(release);
  copy.partial = true;
  copy.cards = copy.cards.filter(card => !missing.has(card.id));
  return copy;
}

// A single supplement file for one card. It carries the delivery identity and
// the card digests, so another revision of the same page cannot be inserted.
export function cardSupplement(release, cardIdValue) {
  const card = release.cards.find(item => item.id === cardIdValue);
  if (!card) {
    throw new Error("Unknown card: " + cardIdValue);
  }
  return {
    format: "assetgate-card/1",
    releaseId: release.releaseId,
    card: structuredClone(card)
  };
}

export function deliveryName(label) {
  const slug = label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
  return (slug || "local-package") + ".release.json";
}
