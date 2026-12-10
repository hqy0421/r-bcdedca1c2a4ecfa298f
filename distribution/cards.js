import { LIMITS } from "../intake/envelope.js";
import { digestHex, utf8Bytes } from "../intake/digest.js";

// A long information sign is split into independently loadable cards.
// Splitting walks complete Unicode code points in original order, so a
// combining sequence or a multi-byte character is never torn apart. Line
// breaks and trailing whitespace are ordinary characters and stay in place;
// joining the pieces in sequence order reproduces the original byte for byte.

export function cardId(entryId, sequence) {
  return entryId + ".card-" + sequence;
}

export function splitIntoPieces(value, limit = LIMITS.cardBytes) {
  if (typeof value !== "string" || value.length === 0) {
    return { ok: false, reason: "text-empty" };
  }
  if (!value.isWellFormed()) {
    return { ok: false, reason: "text-unicode" };
  }
  const pieces = [];
  let current = "";
  let currentBytes = 0;
  for (const char of Array.from(value)) {
    const size = utf8Bytes(char).length;
    if (size > limit) {
      // A single complete character cannot fit on any card. The sign stays
      // on the splitting desk instead of producing an undeliverable card.
      return { ok: false, reason: "card-oversized-character" };
    }
    if (current !== "" && currentBytes + size > limit) {
      pieces.push(current);
      current = char;
      currentBytes = size;
    } else {
      current += char;
      currentBytes += size;
    }
  }
  pieces.push(current);
  return { ok: true, pieces };
}

export async function buildCards(entryId, value, limit = LIMITS.cardBytes) {
  const split = splitIntoPieces(value, limit);
  if (!split.ok) {
    return split;
  }
  const textDigest = await digestHex(value);
  const totalBytes = utf8Bytes(value).length;
  const cards = [];
  for (const [index, piece] of split.pieces.entries()) {
    const bytes = utf8Bytes(piece).length;
    cards.push({
      entry: entryId,
      sequence: index + 1,
      cardCount: split.pieces.length,
      piece,
      bytes,
      textDigest,
      pieceDigest: await digestHex(piece)
    });
  }
  return { ok: true, entry: entryId, textDigest, totalBytes, cards };
}

export function reassemblePieces(cards) {
  const ordered = [...cards].sort((left, right) => left.sequence - right.sequence);
  return ordered.map(card => card.piece).join("");
}

// Verifies one card against the splitting manifest. Returns an error code or
// null when the card genuinely belongs to this delivery at this sequence.
export function verifyCard(card, manifestCard) {
  if (!card || typeof card.piece !== "string") {
    return "card-malformed";
  }
  if (card.entry !== manifestCard.entry || card.sequence !== manifestCard.sequence) {
    return "card-position";
  }
  if (card.textDigest !== manifestCard.textDigest) {
    // The same page and slot from another revision carries a different text
    // digest, so it can never be inserted into this delivery.
    return "card-revision";
  }
  if (card.pieceDigest !== manifestCard.pieceDigest) {
    return "card-digest";
  }
  if (utf8Bytes(card.piece).length !== card.bytes || card.bytes !== manifestCard.bytes) {
    return "card-bytes";
  }
  return null;
}
