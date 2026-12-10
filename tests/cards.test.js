import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ReceivingDesk } from "../workbench/desk.js";
import { splitIntoPieces, buildCards, cardId, verifyCard, reassemblePieces } from "../distribution/cards.js";
import { cardSupplement, partialRelease, releaseText } from "../distribution/package.js";
import { receivePartial, receiveRelease, parseSupplement } from "../distribution/receipt.js";
import { splittingPlan, buildSplitManifest } from "../distribution/splitting.js";
import { Catalog } from "../topology/catalog.js";
import { assessRoots } from "../review/assess.js";
import { planRelease } from "../distribution/plan.js";
import { utf8Bytes } from "../intake/digest.js";

const harborText = readFileSync(new URL("../samples/harbor.json", import.meta.url), "utf8");
const harborData = () => JSON.parse(harborText);
const openHarbor = () => {
  const desk = new ReceivingDesk(() => new Date("2026-12-10T00:00:00Z"));
  desk.open(harborText);
  desk.select("harbor", true);
  return desk;
};
const longOriginal = () => harborData().payloads[0].value;

test("a long sign is cut into ordered cards that each respect the byte allowance", async () => {
  const value = longOriginal();
  const built = await buildCards("long-sign", value);
  assert.equal(built.ok, true);
  assert.equal(built.cards.length, 3);
  assert.ok(built.cards.every(card => utf8Bytes(card.piece).length === card.bytes));
  assert.ok(built.cards.every(card => card.bytes <= 64));
  assert.deepEqual(built.cards.map(card => card.sequence), [1, 2, 3]);
  assert.deepEqual(built.cards.map(card => card.cardCount), [3, 3, 3]);
  assert.equal(built.totalBytes, utf8Bytes(value).length);
});

test("splitting never tears a character apart and keeps newlines and trailing whitespace", async () => {
  const value = "首行\n  缩进行\n\n末尾留白   \n";
  const built = await buildCards("sign", value, 8);
  assert.equal(built.ok, true);
  for (const card of built.cards) {
    assert.ok(card.piece.isWellFormed());
  }
  assert.equal(reassemblePieces(built.cards), value);
  const rejoinedBytes = utf8Bytes(built.cards.map(card => card.piece).join("")).length;
  assert.equal(rejoinedBytes, utf8Bytes(value).length);
});

test("a sign holding a character larger than a whole card stays on the splitting desk", () => {
  // An emoji is a 4-byte code point; with a 3-byte card allowance not even one
  // complete character fits, so the sign cannot leave the desk.
  const split = splitIntoPieces("a😀z", 3);
  assert.deepEqual(split, { ok: false, reason: "card-oversized-character" });
});

test("the packing plan blocks the front door reached by an unsplittable sign", async () => {
  const catalog = new Catalog(harborText);
  const review = assessRoots(catalog, new Map());
  const plan = planRelease(catalog, review, ["harbor"]);
  const tiny = splittingPlan(catalog, plan, 2);
  assert.equal(tiny.blocked[0].reason, "card-oversized-character");
  await assert.rejects(buildSplitManifest(catalog, plan, 2), /card-oversized-character/u);
});

test("a sealed release carries a manifest and per-card digests", async () => {
  const desk = openHarbor();
  const release = JSON.parse(await desk.dispatch());
  assert.equal(release.format, "assetgate-release/1");
  assert.equal(typeof release.releaseId, "string");
  assert.equal(release.cards.length, 3);
  const split = release.manifest.splits[0];
  assert.equal(split.entry, "long-sign");
  assert.equal(split.cardCount, 3);
  assert.equal(split.totalBytes, 177);
  assert.equal(split.cards[0].id, cardId("long-sign", 1));
  // Card declaration holds digests but not the piece text.
  assert.equal("piece" in split.cards[0], false);
  assert.equal(typeof split.cards[0].pieceDigest, "string");
});

test("a complete delivery reassembles every sign byte for byte", async () => {
  const desk = openHarbor();
  const text = await desk.dispatch();
  const receipt = await receiveRelease(text);
  const split = receipt.manifest.splits[0];
  const rebuilt = receipt.register.reconstruct(split);
  assert.equal(rebuilt.complete, true);
  assert.deepEqual(rebuilt.missing, []);
  assert.equal(rebuilt.text, longOriginal());
});

test("a handover desk opens arrived cards and keeps the reading point when one is missing", async () => {
  const source = openHarbor();
  await source.dispatch();
  const full = source.lastRelease;
  const partial = releaseText(partialRelease(full, [cardId("long-sign", 2)]));
  const handover = new ReceivingDesk();
  await handover.receivePartialDelivery(partial);
  assert.equal(handover.receipt.partial, true);
  handover.receiptReader.go("harbor", "root.1");
  const before = handover.receiptReader.open();
  assert.equal(before.mode, "cards");
  assert.deepEqual(before.cardState.arrived, [1, 3]);
  assert.deepEqual(before.cardState.missing, [2]);
  assert.deepEqual(before.cards.filter(card => !card.arrived).map(card => card.sequence), [2]);
  // The reading point survives while the gap is open.
  assert.deepEqual(handover.receiptReader.selection, { rootId: "harbor", key: "root.1", page: 0 });
});

test("supplementing the missing card from the original order resumes and saves the full original", async () => {
  const source = openHarbor();
  await source.dispatch();
  const full = source.lastRelease;
  const handover = new ReceivingDesk();
  await handover.receivePartialDelivery(
    releaseText(partialRelease(full, [cardId("long-sign", 2)])));
  handover.receiptReader.go("harbor", "root.1");
  const supplement = releaseText(cardSupplement(full, cardId("long-sign", 2)));
  const result = await handover.applyCardSupplement(supplement);
  assert.equal(result.sequence, 2);
  assert.equal(handover.receipt.partial, false);
  // Reading continues at the same position, now showing the whole text.
  const view = handover.receiptReader.open();
  assert.equal(view.mode, "text");
  assert.equal(handover.completeOriginalText(), longOriginal());
});

test("the same page and slot from another revision cannot supplement this release", async () => {
  const source = openHarbor();
  await source.dispatch();
  const full = source.lastRelease;
  const revisedData = harborData();
  revisedData.payloads[0].value = longOriginal() + "EXTRA";
  revisedData.entries[1].bytes = utf8Bytes(revisedData.payloads[0].value).length;
  const otherDesk = new ReceivingDesk();
  otherDesk.open(JSON.stringify(revisedData));
  otherDesk.select("harbor", true);
  await otherDesk.dispatch();
  const foreignCard = releaseText(cardSupplement(otherDesk.lastRelease, cardId("long-sign", 2)));
  const handover = new ReceivingDesk();
  await handover.receivePartialDelivery(
    releaseText(partialRelease(full, [cardId("long-sign", 2)])));
  await assert.rejects(handover.applyCardSupplement(foreignCard), /another delivery/u);
  // The gap remains open after the refused foreign card.
  assert.deepEqual(handover.receipt.register.overview()[0].missing, [2]);
});

test("a tampered card piece fails its digest verification", async () => {
  const source = openHarbor();
  await source.dispatch();
  const full = source.lastRelease;
  const supplementDoc = parseSupplement(releaseText(cardSupplement(full, cardId("long-sign", 1))));
  const manifest = full.manifest.splits[0].cards[0];
  supplementDoc.card.piece = supplementDoc.card.piece + " ";
  assert.notEqual(verifyCard(supplementDoc.card, manifest), null);
});

test("partial and complete deliveries each reject the wrong receiving path", async () => {
  const source = openHarbor();
  await source.dispatch();
  const full = source.lastRelease;
  const partialText = releaseText(partialRelease(full, [cardId("long-sign", 2)]));
  await assert.rejects(receiveRelease(partialText), /handover card desk/u);
  await assert.rejects(receivePartial(releaseText(full)), /complete delivery/u);
});

test("a short sign that fits one card is delivered as an ordinary payload without splits", async () => {
  const desk = new ReceivingDesk();
  desk.open(harborText);
  desk.select("brief", true);
  const release = JSON.parse(await desk.dispatch());
  assert.deepEqual(release.manifest.splits, []);
  assert.deepEqual(release.cards, []);
  assert.deepEqual(release.manifest.payloads, ["brief-copy"]);
});

test("shared split text is cut once even when several doors reach it", async () => {
  const data = harborData();
  data.roots.push({ id: "second", title: "Second route", entry: "long-sign" });
  const desk = new ReceivingDesk();
  desk.open(JSON.stringify(data));
  desk.select("harbor", true);
  desk.select("second", true);
  const release = JSON.parse(await desk.dispatch());
  assert.equal(release.manifest.splits.length, 1);
  assert.equal(release.cards.length, 3);
});
