import { LIMITS } from "../intake/envelope.js";
import { digestHex } from "../intake/digest.js";
import { buildCards, splitIntoPieces } from "./cards.js";

// The splitting desk sits beside packing. It keeps the measured text payloads
// and cuts the long signs into separately loadable cards. A sign whose own
// characters exceed the card allowance never leaves the desk and blocks the
// front doors that reach it.

function textPayloadPositions(catalog, plan) {
  const positions = new Set();
  for (const position of plan.payloads) {
    const row = catalog.shipment.payloads[position];
    if (row?.encoding === "utf8") {
      positions.add(position);
    }
  }
  return [...positions].sort((a, b) => a - b);
}

function owningEntry(catalog, payloadPosition) {
  const payload = catalog.shipment.payloads[payloadPosition];
  const owners = catalog.payloadOwners.get(payload?.name) ?? [];
  return owners
    .map(position => catalog.inspections[position])
    .find(check => !check.issues.length) ?? null;
}

// Synchronous clearance check used by the packing plan: it reports which long
// signs need cards and which signs cannot leave the splitting desk.
export function splittingPlan(catalog, plan, limit = LIMITS.cardBytes) {
  const splits = [];
  const blocked = [];
  for (const payloadPosition of textPayloadPositions(catalog, plan)) {
    const payload = catalog.shipment.payloads[payloadPosition];
    const value = payload.value;
    const owner = owningEntry(catalog, payloadPosition);
    const split = splitIntoPieces(value, limit);
    if (!split.ok) {
      blocked.push({
        payload: payload.name,
        entry: owner?.id ?? null,
        reason: split.reason,
        measured: utf8Length(value)
      });
      continue;
    }
    if (split.pieces.length > 1) {
      splits.push({
        payload: payload.name,
        payloadPosition,
        entry: owner?.id ?? null,
        measured: utf8Length(value),
        cardCount: split.pieces.length,
        cardBytes: split.pieces.map(piece => utf8Length(piece))
      });
    }
  }
  return { splits, blocked };
}

function utf8Length(value) {
  return new TextEncoder().encode(value).length;
}

// Builds the sealed card manifest for every long sign in the plan. Throws if
// a reached sign cannot be split, mirroring the packing refusal gate.
export async function buildSplitManifest(catalog, plan, limit = LIMITS.cardBytes) {
  const preview = splittingPlan(catalog, plan, limit);
  if (preview.blocked.length) {
    const first = preview.blocked[0];
    const error = new Error("Splitting stopped: " + first.reason + " for " + first.payload);
    error.code = first.reason;
    error.detail = first.payload;
    throw error;
  }
  const manifest = [];
  for (const split of preview.splits) {
    const payload = catalog.shipment.payloads[split.payloadPosition];
    const built = await buildCards(split.entry, payload.value, limit);
    if (!built.ok) {
      const error = new Error("Splitting stopped: " + built.reason);
      error.code = built.reason;
      error.detail = split.payload;
      throw error;
    }
    manifest.push({
      entry: split.entry,
      payload: split.payload,
      payloadPosition: split.payloadPosition,
      cardCount: built.cards.length,
      totalBytes: built.totalBytes,
      textDigest: built.textDigest,
      cards: built.cards
    });
  }
  return manifest;
}

// Stable identity of a delivery's splitting manifest. Supplements are matched
// against this, so a card cut from another revision never joins this release.
export async function releaseIdentity(name, roots, splitManifest) {
  const basis = JSON.stringify({
    name,
    roots: [...roots],
    splits: splitManifest.map(split => ({
      entry: split.entry,
      textDigest: split.textDigest,
      cards: split.cards.map(card => [card.sequence, card.pieceDigest])
    }))
  });
  return digestHex(basis);
}
