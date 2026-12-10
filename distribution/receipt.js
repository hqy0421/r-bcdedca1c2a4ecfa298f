import { fieldsOutside, LIMITS, record } from "../intake/envelope.js";
import { utf8Bytes } from "../intake/digest.js";
import { Catalog } from "../topology/catalog.js";
import { assessRoots } from "../review/assess.js";
import { planRelease } from "./plan.js";
import { cardId, verifyCard } from "./cards.js";
import { releaseIdentity } from "./splitting.js";
import { SplitRegister } from "./register.js";

function parseDocument(text) {
  if (typeof text !== "string" || text.length > LIMITS.documentBytes * 2 ||
    new TextEncoder().encode(text).length > LIMITS.documentBytes * 2) {
    throw new Error("Delivery exceeds receiving limit");
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error("Delivery is not readable JSON");
  }
  if (!record(document) || document.format !== "assetgate-release/1") {
    throw new Error("Unrecognized delivery format");
  }
  if (fieldsOutside(document, ["format", "releaseId", "manifest", "cards", "bundle", "partial"]).length) {
    throw new Error("Unexpected attachment in delivery");
  }
  const manifest = document.manifest;
  if (!record(manifest) ||
    fieldsOutside(manifest, ["roots", "entries", "payloads", "decodedBytes", "splits"]).length) {
    throw new Error("Invalid delivery manifest");
  }
  return document;
}

function readRelease(text) {
  const document = parseDocument(text);
  return document;
}

function requireList(stated, actual, label) {
  if (!Array.isArray(stated) || stated.length !== actual.length) {
    throw new Error(label + " count differs from packed material");
  }
  for (const [index, value] of actual.entries()) {
    if (stated[index] !== value) {
      throw new Error(label + " differs at position " + (index + 1));
    }
  }
}

async function verifySplits(document) {
  const splits = document.manifest.splits ?? [];
  if (!Array.isArray(splits) || splits.length > LIMITS.cards) {
    throw new Error("Invalid splitting manifest");
  }
  const expectedId = await releaseIdentity(
    document.bundle.name, document.manifest.roots, splits);
  if (document.releaseId !== expectedId) {
    throw new Error("Delivery identity does not match its splitting manifest");
  }
  const declaredCards = [];
  for (const split of splits) {
    if (!record(split) || fieldsOutside(split,
      ["entry", "payload", "cardCount", "totalBytes", "textDigest", "cards"]).length) {
      throw new Error("Invalid splitting manifest");
    }
    if (!Array.isArray(split.cards) || split.cards.length !== split.cardCount) {
      throw new Error("Card count differs from the splitting manifest");
    }
    let total = 0;
    split.cards.forEach((card, index) => {
      if (!record(card) || fieldsOutside(card,
        ["id", "entry", "sequence", "cardCount", "bytes", "textDigest", "pieceDigest"]).length) {
        throw new Error("Invalid card declaration");
      }
      if (card.entry !== split.entry || card.sequence !== index + 1 ||
        card.cardCount !== split.cardCount || card.id !== cardId(split.entry, index + 1)) {
        throw new Error("Card ordering differs from the splitting manifest");
      }
      total += card.bytes;
      declaredCards.push(card);
    });
    if (total !== split.totalBytes) {
      throw new Error("Card byte total differs from the sign length");
    }
  }
  return declaredCards;
}

const CARD_FIELDS = ["id", "releaseId", "entry", "sequence", "cardCount", "piece", "bytes", "textDigest", "pieceDigest"];

function verifyArrivedCards(document, declaredCards) {
  const byId = new Map(declaredCards.map(card => [card.id, card]));
  const seen = new Set();
  for (const card of document.cards ?? []) {
    if (!record(card) || fieldsOutside(card, CARD_FIELDS).length) {
      throw new Error("Invalid delivered card");
    }
    if (card.releaseId !== document.releaseId) {
      throw new Error("Card belongs to another delivery");
    }
    const manifest = byId.get(card.id);
    if (!manifest) {
      throw new Error("Delivery contains a card outside its manifest");
    }
    if (seen.has(card.id)) {
      throw new Error("Delivery repeats a card");
    }
    seen.add(card.id);
    const code = verifyCard(card, manifest);
    if (code) {
      throw new Error("Card verification refused: " + code);
    }
  }
  return seen;
}

export async function receiveRelease(text) {
  const document = readRelease(text);
  if (document.partial) {
    throw new Error("Open partial deliveries through the handover card desk");
  }
  const declaredCards = await verifySplits(document);
  const arrived = verifyArrivedCards(document, declaredCards);
  if (arrived.size !== declaredCards.length) {
    throw new Error("Delivery is missing cards; receive it as a partial delivery");
  }
  const catalog = new Catalog(JSON.stringify(document.bundle));
  const review = assessRoots(catalog, new Map());
  const ids = catalog.shipment.roots.map(root => root.id);
  const plan = planRelease(catalog, review, ids);
  if (!plan.ready) {
    throw new Error("Packed material includes a blocked front door");
  }
  if (plan.entries.length !== catalog.shipment.entries.length) {
    throw new Error("Delivery contains an entry outside its front doors");
  }
  if (plan.payloads.length !== catalog.shipment.payloads.length) {
    throw new Error("Delivery contains an unassigned payload");
  }
  const { manifest } = document;
  requireList(manifest.roots, plan.roots, "Front-door list");
  requireList(manifest.entries, catalog.shipment.entries.map(row => row.id), "Entry list");
  requireList(manifest.payloads, catalog.shipment.payloads.map(row => row.name), "Payload list");
  if (manifest.decodedBytes !== plan.bytes) {
    throw new Error("Manifest byte count differs from measured material");
  }
  // Every split sign must reconstruct to exactly the payload in the bundle.
  const register = new SplitRegister(document);
  for (const split of manifest.splits ?? []) {
    const rebuilt = register.reconstruct(split);
    const payload = catalog.shipment.payloads.find(row => row.name === split.payload);
    if (!payload || rebuilt.text !== payload.value) {
      throw new Error("Reassembled sign differs from the delivered payload");
    }
    if (utf8Bytes(rebuilt.text).length !== split.totalBytes) {
      throw new Error("Reassembled sign length differs from the manifest");
    }
  }
  return { catalog, review, plan, manifest, register, partial: false, bundle: document.bundle };
}

// A partial delivery carries the closed bundle, the full splitting manifest
// and only the cards that have arrived. The handover desk can open the
// delivered material, keep the reading position through the gap, and accept
// supplements until every card is present.
export async function receivePartial(text) {
  const document = parseDocument(text);
  if (!document.partial) {
    throw new Error("That is a complete delivery; use the regular handover");
  }
  const declaredCards = await verifySplits(document);
  const arrived = verifyArrivedCards(document, declaredCards);
  if (arrived.size === declaredCards.length) {
    throw new Error("Every card is present; receive this as a complete delivery");
  }
  const catalog = new Catalog(JSON.stringify(document.bundle));
  const review = assessRoots(catalog, new Map());
  const ids = catalog.shipment.roots.map(root => root.id);
  const plan = planRelease(catalog, review, ids);
  if (!plan.ready) {
    throw new Error("Packed material includes a blocked front door");
  }
  const register = new SplitRegister(document);
  await register.expectIdentity();
  return {
    catalog,
    review,
    plan,
    manifest: document.manifest,
    register,
    partial: true,
    bundle: document.bundle,
    arrivedCount: arrived.size,
    cardCount: declaredCards.length
  };
}

export function parseSupplement(text) {
  if (typeof text !== "string" ||
    new TextEncoder().encode(text).length > LIMITS.documentBytes) {
    throw new Error("Supplement exceeds receiving limit");
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error("Supplement is not readable JSON");
  }
  if (!record(document) || document.format !== "assetgate-card/1") {
    throw new Error("Unrecognized card supplement format");
  }
  if (fieldsOutside(document, ["format", "releaseId", "card"]).length) {
    throw new Error("Unexpected attachment in supplement");
  }
  if (typeof document.releaseId !== "string" || !record(document.card)) {
    throw new Error("Invalid card supplement");
  }
  if (fieldsOutside(document.card, CARD_FIELDS).length) {
    throw new Error("Invalid card supplement");
  }
  return document;
}

export function receiptSummary(receipt) {
  const { catalog, review, plan } = receipt;
  const roots = plan.roots.map(id => {
    const { closure, trace } = review.roots.get(id);
    return {
      id,
      title: trace.root.title,
      entries: closure.entries.size,
      payloads: closure.payloads.size,
      leaves: closure.leaves,
      bytes: closure.byteLength
    };
  });
  return {
    name: catalog.shipment.name,
    roots,
    entries: plan.entries.length,
    payloads: plan.payloads.length,
    bytes: plan.bytes,
    sharedBytes: plan.sharing.reduce((sum, row) => sum + row.savedBytes, 0),
    partial: Boolean(receipt.partial),
    cards: receipt.register ? receipt.register.overview() : []
  };
}
