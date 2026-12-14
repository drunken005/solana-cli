const {
    Connection,
    TransactionExpiredBlockheightExceededError,
    TransactionExpiredTimeoutError,
} = require("@solana/web3.js");
const {setTimeout: delay} = require("node:timers/promises");

const COMMITMENT_RANK = {
    processed: 0, recent: 0,
    confirmed: 1, single: 1, singleGossip: 1,
    finalized: 2, max: 2, root: 2,
};

// Proxy requests use HTTP throughout; SDK confirmation otherwise opens a
// separate WebSocket connection that does not inherit the HTTP proxy agent.
class HttpRpcConnection extends Connection {
    async confirmTransaction(strategy, commitment) {
        if (typeof strategy !== "object" || strategy === null || !("lastValidBlockHeight" in strategy)) {
            return super.confirmTransaction(strategy, commitment);
        }
        const {signature, lastValidBlockHeight, abortSignal} = strategy;
        const target = commitment || this.commitment || "finalized";
        const targetRank = COMMITMENT_RANK[target];
        if (targetRank === undefined) {
            throw new Error(`Unsupported commitment: ${target}`);
        }
        const timeoutSeconds = 180;
        const deadline = Date.now() + timeoutSeconds * 1000;
        while (true) {
            abortSignal?.throwIfAborted();
            let response = await this.getSignatureStatuses([signature], {searchTransactionHistory: true});
            let status = response.value[0];
            if (status === null && await this.getBlockHeight("confirmed") > lastValidBlockHeight) {
                // Recheck after observing expiry: the transaction may already
                // have landed while its confirmation notification was missed.
                response = await this.getSignatureStatuses([signature], {searchTransactionHistory: true});
                status = response.value[0];
                if (status === null) {
                    throw new TransactionExpiredBlockheightExceededError(signature);
                }
            }
            abortSignal?.throwIfAborted();
            if (status !== null) {
                const level = status.confirmationStatus
                    || (status.confirmations === null ? "finalized" : status.confirmations > 0 ? "confirmed" : "processed");
                if (status.err || COMMITMENT_RANK[level] >= targetRank) {
                    return {context: response.context, value: {err: status.err}};
                }
            }
            if (Date.now() >= deadline) {
                throw new TransactionExpiredTimeoutError(signature, timeoutSeconds);
            }
            await delay(1000, undefined, {signal: abortSignal});
        }
    }
}

module.exports = HttpRpcConnection;
