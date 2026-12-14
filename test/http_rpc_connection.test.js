const assert = require("node:assert/strict");
const {test, mock} = require("node:test");
const timers = require("node:timers/promises");
const {
    Connection: SolConnection,
    TransactionExpiredBlockheightExceededError,
    TransactionExpiredTimeoutError,
} = require("@solana/web3.js");

// Exercise polling transitions without waiting for real block production.
const delay = mock.method(timers, "setTimeout", async () => {});
const HttpRpcConnection = require("../src/http_rpc_connection");
delay.mock.restore();

const signature = "4EcgcLjFEG2TzQWR7UBbsgmdsk8TDiJ2suXmBHPogHdhZasWo7kxqpEerYhaeRdSp1i5jXg2Wj9iTzdVXj2XvUXe";
const strategy = {signature, blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 100};
const status = (confirmationStatus, err = null) => ({confirmationStatus, err});

function connection(statuses, height = 90) {
    const rpc = new HttpRpcConnection("https://api.devnet.solana.com", "confirmed");
    rpc.onSignature = () => assert.fail("HTTP confirmation must not subscribe to WebSocket");
    rpc.getSignatureStatuses = async (signatures, options) => {
        assert.deepEqual(signatures, [signature]);
        assert.equal(options.searchTransactionHistory, true);
        assert(statuses.length > 0, "unexpected status query");
        return {context: {slot: 123}, value: [statuses.shift()]};
    };
    rpc.getBlockHeight = async commitment => {
        assert.equal(commitment, "confirmed");
        return height;
    };
    return rpc;
}

test("confirmed transaction succeeds even after blockhash expiry", async () => {
    const rpc = connection([status("confirmed")], 101);
    rpc.getBlockHeight = () => assert.fail("a landed transaction must not be expired");
    assert.deepEqual(await rpc.confirmTransaction(strategy), {context: {slot: 123}, value: {err: null}});
});

test("pending transaction is polled until confirmed", async () => {
    await connection([null, status("processed"), status("confirmed")]).confirmTransaction(strategy);
});

test("finalized commitment waits beyond confirmed", async () => {
    const statuses = [status("confirmed"), status("finalized")];
    await connection(statuses, 101).confirmTransaction(strategy, "finalized");
    assert.equal(statuses.length, 0);
});

test("expired transaction is checked once more before rejecting", async () => {
    await assert.rejects(connection([null, null], 101).confirmTransaction(strategy), error => {
        assert(error instanceof TransactionExpiredBlockheightExceededError);
        assert.equal(error.signature, signature);
        return true;
    });
});

test("late status observation prevents false expiry", async () => {
    await connection([null, status("finalized")], 101).confirmTransaction(strategy, "finalized");
});

test("execution error is returned to the caller", async () => {
    const err = {InstructionError: [0, "InvalidArgument"]};
    const result = await connection([status("confirmed", err)]).confirmTransaction(strategy);
    assert.deepEqual(result.value.err, err);
});

test("legacy finalized status with null confirmations is accepted", async () => {
    await connection([{confirmations: null, err: null}]).confirmTransaction(strategy, "finalized");
});

test("abort signal stops confirmation before any RPC request", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    controller.abort(reason);
    await assert.rejects(connection([]).confirmTransaction({...strategy, abortSignal: controller.signal}), error => error === reason);
});

test("landed transaction that never reaches target commitment times out", async t => {
    let clock = 0;
    t.mock.method(Date, "now", () => (clock += 181000));
    await assert.rejects(connection([status("processed")]).confirmTransaction(strategy, "finalized"), TransactionExpiredTimeoutError);
});

test("unsupported commitment fails explicitly", async () => {
    await assert.rejects(connection([]).confirmTransaction(strategy, "invalid"), /Unsupported commitment/);
});

test("legacy and durable nonce strategies retain SDK behavior", async t => {
    const calls = [];
    t.mock.method(SolConnection.prototype, "confirmTransaction", async (...args) => {calls.push(args); return "delegated";});
    const rpc = connection([]);
    assert.equal(await rpc.confirmTransaction(signature, "confirmed"), "delegated");
    const durableNonce = {signature, nonceAccountPubkey: "test", nonceValue: "test"};
    assert.equal(await rpc.confirmTransaction(durableNonce, "finalized"), "delegated");
    assert.deepEqual(calls, [[signature, "confirmed"], [durableNonce, "finalized"]]);
});

test("proxy provider and Umi both use HTTP confirmation", t => {
    const Connection = require("../src/connection");
    const previous = process.env.SOLANA_PROXY;
    t.after(() => {
        if (previous === undefined) delete process.env.SOLANA_PROXY;
        else process.env.SOLANA_PROXY = previous;
    });
    process.env.SOLANA_PROXY = "http://127.0.0.1:7890";
    assert(Connection.provider("devnet") instanceof HttpRpcConnection);
    assert(Connection.umiProvider("devnet").rpc.connection instanceof HttpRpcConnection);
});
