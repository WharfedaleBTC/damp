import { describe, expect, it, vi } from "vitest";

vi.mock("./policy-registry", () => ({ resolvePolicySnapshot: vi.fn() }));

import type { PolicySnapshot } from "./domain";
import { blockedSince, describePolicyEvent, pageOf, pauseEvents, policyEvents } from "./policy-timeline";

const coin = (n: number) => ({ txid: n.toString(16).padStart(64, "0"), vout: n });

function snapshot(sequence: number, script: string, entries: ReturnType<typeof coin>[]): PolicySnapshot {
  return {
    schema: "simplicity-damp-registry-v1",
    protocol: "simplicity-damp/v0.2",
    deploymentId: "aa".repeat(32),
    sequence,
    parentPolicyRoot: sequence ? "bb".repeat(32) : null,
    parentVerifierScriptHash: sequence ? "cc".repeat(32) : null,
    treeDepth: 4,
    setRoot: "dd".repeat(32),
    entryCount: entries.length,
    policyRoot: sequence.toString(16).padStart(64, "0"),
    verifierProgramHash: "ee".repeat(32),
    verifierScriptPubkey: script,
    entries,
  };
}

describe("policy timeline", () => {
  const history = [snapshot(0, "5100", []), snapshot(1, "5101", [coin(1), coin(2)]), snapshot(2, "5102", [coin(2)])];
  const known = new Map(history.map((policy) => [policy.verifierScriptPubkey, policy]));
  const hops = [
    { txid: "01".repeat(32), scriptPubkey: "5100", blockHeight: 10 },
    { txid: "02".repeat(32), scriptPubkey: "5100", blockHeight: 11 },
    { txid: "03".repeat(32), scriptPubkey: "5101", blockHeight: 20 },
    { txid: "04".repeat(32), scriptPubkey: "5101", blockHeight: 21 },
    { txid: "05".repeat(32), scriptPubkey: "5102", blockHeight: 30 },
  ];

  it("dates each policy by the spend that moved the verifier into its script, newest first", () => {
    const events = policyEvents(known, hops, "5102");
    expect(events.map((e) => [e.number, e.snapshot.sequence, e.blockHeight, e.active])).toEqual([[3, 2, 30, true], [2, 1, 20, false], [1, 0, 10, false]]);
    expect(events[0].removed).toEqual([coin(1)]);
    expect(events[1].added).toEqual([coin(1), coin(2)]);
  });

  it("describes changes and when each blocked coin was added", () => {
    const events = policyEvents(known, hops, "5102");
    expect(events.map(describePolicyEvent)).toEqual(["Unblocked 1 coin", "Blocked 2 coins", "Initial policy: no blocked coins"]);
    expect([...blockedSince(events)]).toEqual([[`${coin(2).txid}:2`, 2]]);
  });

  it("finds pauses and resumes, and keeps a resumed policy's first activation", () => {
    const paused = [...hops, { txid: "06".repeat(32), scriptPubkey: "51ff", blockHeight: 40 }, { txid: "07".repeat(32), scriptPubkey: "5102", blockHeight: 50 }];
    expect(pauseEvents(paused, "51ff").map((e) => [e.kind, e.blockHeight])).toEqual([["resumed", 50], ["paused", 40]]);
    expect(policyEvents(known, paused, "5102", "51ff")[0]).toMatchObject({ number: 3, blockHeight: 30, active: true });
    // Paused: the newest event is still the policy the verifier left, not active.
    expect(policyEvents(known, paused.slice(0, -1), "51ff", "51ff")[0]).toMatchObject({ number: 3, active: false });
  });

  it("counts a return to an earlier list as an update of its own", () => {
    const back = [...hops.slice(0, 4), { txid: "08".repeat(32), scriptPubkey: "5100", blockHeight: 25 }];
    const events = policyEvents(known, back, "5100");
    expect(events.map((e) => [e.number, e.snapshot.sequence, e.blockHeight, e.active])).toEqual([[3, 0, 25, true], [2, 1, 20, false], [1, 0, 10, false]]);
    expect(events.map(describePolicyEvent)).toEqual(["Unblocked 2 coins", "Blocked 2 coins", "Initial policy: no blocked coins"]);
    expect(blockedSince(events).size).toBe(0);
  });

  it("pages lists", () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    expect(pageOf(items, 0, 5)).toMatchObject({ rows: [0, 1, 2, 3, 4], from: 1, to: 5, total: 12, pages: 3 });
    expect(pageOf(items, 9, 5)).toMatchObject({ rows: [10, 11], page: 2, from: 11, to: 12 });
    expect(pageOf([], 0, 5)).toMatchObject({ rows: [], from: 0, to: 0, pages: 1 });
  });
});
