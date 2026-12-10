import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describeError, LIMITS } from "../intake/envelope.js";
import { ReceivingDesk } from "./desk.js";
import { boundedText, writeDelivery } from "./local-files.js";

const usage = [
  "AssetGate local receiving",
  "  node workbench/cli.js inspect <shipment.json>",
  "  node workbench/cli.js trace <shipment.json> <door>",
  "  node workbench/cli.js pack <shipment.json> <new-delivery.json> <door> [door ...]",
  "  node workbench/cli.js partial <shipment.json> <new-delivery.json> <held-card-id> [held-card-id ...] -- <door> [door ...]",
  "  node workbench/cli.js supplement <shipment.json> <card-id> <door> [door ...]",
  "  node workbench/cli.js verify <delivery.json> [shipment.json]",
  "  node workbench/cli.js apply-card <partial-delivery.json> <card-file.json>",
  "  node workbench/cli.js export-original <complete-delivery.json> <output.txt>"
].join("\n");

function requireArguments(actual, min, max) {
  if (actual.length < min || actual.length > max) {
    throw new Error(usage);
  }
}

async function openShipment(desk, file) {
  desk.open(await boundedText(file, LIMITS.documentBytes));
}

function inspectionReport(desk) {
  const answers = [];
  for (const { trace, closure } of desk.review.roots.values()) {
    answers.push({
      id: trace.root.id,
      title: trace.root.title,
      ready: closure.ready,
      bytes: closure.byteLength,
      leafPositions: closure.leaves
    });
  }
  const allReady = answers.map(door => door.id);
  return {
    shipment: desk.catalog.shipment.name,
    summary: desk.summary(),
    frontDoors: answers,
    intakeIssues: desk.queue.filter(row => row.issues.length).map(row => ({
      line: row.position + 1,
      id: row.id,
      issues: row.issues
    })),
    incidents: desk.incidents(),
    splitting: desk.splittingPreview(allReady)
  };
}

function traceReport(desk, id) {
  desk.setCursor(id, "root");
  const assessment = desk.review.roots.get(id);
  const { trace, closure } = assessment;
  return {
    shipment: desk.catalog.shipment.name,
    frontDoor: trace.root,
    ready: closure.ready,
    truncated: trace.truncated,
    visits: trace.visits.map(visit => ({
      key: visit.key,
      parent: visit.parent,
      target: visit.target,
      status: visit.status,
      reasons: visit.reasons
    }))
  };
}

async function pack(desk, file, output, ids) {
  await openShipment(desk, file);
  for (const id of ids) {
    desk.select(id, true);
  }
  const plan = desk.plan();
  if (!plan.ready) {
    return {
      code: 2,
      document: {
        ready: false,
        refused: plan.refused
      }
    };
  }
  const text = await desk.dispatch();
  await writeDelivery(output, text);
  return {
    code: 0,
    document: {
      output: resolve(output),
      ...desk.handover().summary
    }
  };
}

async function partial(desk, file, output, heldCards, ids) {
  await openShipment(desk, file);
  for (const id of ids) {
    desk.select(id, true);
  }
  const plan = desk.plan();
  if (!plan.ready) {
    return { code: 2, document: { ready: false, refused: plan.refused } };
  }
  const text = await desk.dispatchPartial(heldCards);
  await writeDelivery(output, text);
  return {
    code: 0,
    document: {
      output: resolve(output),
      heldCards,
      ...desk.handover().summary
    }
  };
}

async function supplement(desk, file, cardIdValue, ids) {
  await openShipment(desk, file);
  for (const id of ids) {
    desk.select(id, true);
  }
  if (!desk.plan().ready) {
    throw new Error("Selected front doors are not clear for packing");
  }
  await desk.dispatch();
  return { code: 0, text: desk.supplementText(cardIdValue) };
}

export async function runCli(args) {
  if (!args.length || args[0] === "--help") {
    return { code: 0, text: usage };
  }
  const [command, ...entries] = args;
  const desk = new ReceivingDesk();
  const [file, second, ...rest] = entries;
  if (command === "inspect") {
    requireArguments(entries, 1, 1);
    await openShipment(desk, file);
    return { code: 0, document: inspectionReport(desk) };
  }
  if (command === "trace") {
    requireArguments(entries, 2, 2);
    await openShipment(desk, file);
    const document = traceReport(desk, second);
    return { code: document.ready ? 0 : 2, document };
  }
  if (command === "pack") {
    requireArguments(entries, 3, LIMITS.roots + 2);
    return pack(desk, file, second, rest);
  }
  if (command === "partial") {
    const separator = entries.indexOf("--");
    if (separator < 3) {
      throw new Error(usage);
    }
    const heldCards = entries.slice(2, separator);
    const ids = entries.slice(separator + 1);
    if (!ids.length) {
      throw new Error(usage);
    }
    return partial(desk, entries[0], entries[1], heldCards, ids);
  }
  if (command === "supplement") {
    requireArguments(entries, 3, LIMITS.roots + 3);
    return supplement(desk, file, second, rest);
  }
  if (command === "verify") {
    requireArguments(entries, 1, 2);
    await desk.receive(await boundedText(file, LIMITS.documentBytes * 2));
    if (second) {
      await openShipment(desk, second);
    }
    return { code: 0, document: desk.handover() };
  }
  if (command === "apply-card") {
    requireArguments(entries, 2, 2);
    await desk.receivePartialDelivery(await boundedText(file, LIMITS.documentBytes * 2));
    const cardText = await boundedText(second, LIMITS.documentBytes);
    const result = await desk.applyCardSupplement(cardText);
    return { code: 0, document: { applied: result, handover: desk.handover().summary } };
  }
  if (command === "export-original") {
    requireArguments(entries, 2, 2);
    await desk.receive(await boundedText(file, LIMITS.documentBytes * 2));
    await writeDelivery(second, desk.completeOriginalText());
    return { code: 0, document: { output: resolve(second) } };
  }
  throw new Error(usage);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const result = await runCli(process.argv.slice(2));
    console.log(result.text ?? JSON.stringify(result.document, null, 2));
    process.exitCode = result.code;
  } catch (error) {
    const { message, at } = describeError(error);
    console.error(at === "$" ? message : message + " (" + at + ")");
    process.exitCode = 1;
  }
}
