use anyhow::Context;
use elements::Transaction;

/// Fee rate the signer requires, in fee-asset base units per 1000 virtual bytes. Ten times the
/// Wharfedale mempool's minimum (`min_fee_per_kvb = 10`), so a node with a raised minimum still
/// relays DAMP transactions.
pub const FEE_PER_KVB: u64 = 100;

/// The minimum fee of a finalized transaction: `ceil(vsize · FEE_PER_KVB / 1000)`, with
/// `vsize = ceil(weight / 4)` as the Wharfedale mempool computes it.
#[must_use]
pub fn minimum_fee(transaction: &Transaction) -> u64 {
    let vsize = (transaction.weight() as u64).div_ceil(4);
    (vsize * FEE_PER_KVB).div_ceil(1000)
}

/// Validate the reviewed fee against the exact finalized transaction: every witness and proof
/// is present, so its weight is exact.
pub fn validate_network_fee(transaction: &Transaction, reviewed_fee: u64) -> anyhow::Result<()> {
    let paid_fee = transaction
        .output
        .iter()
        .filter(|output| output.is_fee())
        .try_fold(0u64, |sum, output| {
            let value = output
                .value
                .explicit()
                .context("fee output value must be explicit")?;
            sum.checked_add(value).context("transaction fee overflow")
        })?;
    anyhow::ensure!(
        paid_fee == reviewed_fee,
        "final transaction fee differs from the reviewed fee"
    );

    let minimum = minimum_fee(transaction);
    anyhow::ensure!(
        paid_fee >= minimum,
        "reviewed fee is below the finalized transaction's minimum of {minimum} base units"
    );
    Ok(())
}
