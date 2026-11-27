import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/store", () => ({
  clearLatestReceipt: vi.fn(),
  getLatestReceipt: vi.fn(),
  putTxidKeyedReceipt: vi.fn(),
}));

import { OperationReceiptPanel } from "./operation-receipt";

afterEach(cleanup);

const receipt = {
  schema: "simplicity-damp-operation-receipt-v3",
  deploymentId: "11".repeat(32),
  signerProfileId: `wharfedale/0202020202020202020202020202020202020202020202020202020202020202:${"aa".repeat(32)}`,
  operation: "transfer",
  txid: "22".repeat(32),
  amount: "123",
  ticker: "DAMP",
  createdAt: "2026-08-21T10:00:00.000Z",
} as const;

describe("operation receipt panel", () => {
  it("renders a terminal txid receipt and deliberate reset action", () => {
    const onReset = vi.fn();
    render(<OperationReceiptPanel receipt={receipt} network="wharfedale/0202020202020202020202020202020202020202020202020202020202020202" amountLabel="1.23 DAMP" resetLabel="Start a new transfer" tone="holder" onReset={onReset} />);

    expect(screen.getByRole("status")).toHaveTextContent("prevents the reviewed operation from being signed or broadcast again");
    expect(screen.getByRole("link", { name: /View transaction/ })).toHaveAttribute("rel", expect.stringContaining("noreferrer"));
    fireEvent.click(screen.getByRole("button", { name: "Start a new transfer" }));
    expect(onReset).toHaveBeenCalledOnce();
  });

  it("uses issuer action grammar and omits an explorer link for another chain", () => {
    render(<OperationReceiptPanel receipt={{ ...receipt, operation: "reissuance" }} network={`wharfedale/${"03".repeat(32)}`} amountLabel="9 DAMP base units" resetLabel="Start a new reissuance" tone="issuer" onReset={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Start a new reissuance" })).toHaveClass("primary");
    expect(screen.queryByRole("link", { name: /View transaction/ })).not.toBeInTheDocument();
  });
});
