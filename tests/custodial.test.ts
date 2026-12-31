import { FastifyInstance } from "fastify";
import Long from "long";

jest.mock("../config/config", () => ({
  __esModule: true,
  default: {
    env: "test",
    serverHost: "127.0.0.1:8080",
    domain: "example.com",
    domainUrl: "https://example.com",
    backend: "lnd",
    singlePaymentForwardWithdrawLimit: 5,
    disableCustodial: false,
  },
}));

import build from "../src/app";
import getDb from "../src/db/db";
import { createUser } from "../src/db/user";
import { lnrpc } from "../src/proto";

const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
  checkPeerConnected: jest.Mock;
  sendPaymentSync: jest.Mock;
  lookupPayment: jest.Mock;
  addInvoice: jest.Mock;
  __invoicesStream: NodeJS.EventEmitter;
  __paymentHashOf: (paymentRequest: string) => string;
};

let app: FastifyInstance;
let userCounter = 0;

/** A new user with a withdrawal code, so tests don't share balances. */
async function newUser() {
  const db = await getDb();
  const alias = `user${userCounter}`;
  const code = `code${userCounter}`;
  const pubkey = (10 + userCounter).toString(16).padStart(2, "0").repeat(33);
  userCounter++;
  await createUser(db, { alias, pubkey });
  await db.run("INSERT INTO withdrawalCode (code, userAlias) VALUES (?, ?)", code, alias);
  return { alias, code, pubkey };
}

async function addSettledPayment(alias: string, amountSat: number) {
  const db = await getDb();
  const paymentRequest = `lnbc-in-${alias}-${Math.random()}`;
  await db.run(
    `INSERT INTO payment (paymentRequest, userAlias, amountSat, settled, forwarded, createdAt)
    VALUES (?, ?, ?, 1, 0, ?)`,
    paymentRequest,
    alias,
    amountSat,
    Date.now(),
  );
  return paymentRequest;
}

async function getChallenge(code: string) {
  const response = await app.inject({ method: "GET", url: `/withdraw/${code}?balanceCheck` });
  return response.json() as { k1: string; maxWithdrawable: number; currentBalance: number };
}

// A payment hash belongs to one withdrawal, so each test's invoices carry its
// withdrawal code.
const invoice = (code: string, msat: number, label = "a") => `lntest:${msat}:${code}-${label}`;

const callback = (code: string, k1: string, pr: string) =>
  app.inject({ method: "GET", url: `/withdraw/${code}/callback?k1=${k1}&pr=${pr}` });

const flush = () => new Promise((resolve) => setTimeout(resolve, 30));

async function rowsOf(alias: string) {
  const db = await getDb();
  return db.all<{ forwarded: number; reservedFor: string | null }[]>(
    "SELECT forwarded, reservedFor FROM payment WHERE userAlias = ? ORDER BY rowid",
    alias,
  );
}

beforeAll(async () => {
  lndApiMock.checkPeerConnected.mockImplementation(async () => false);
  app = await build();
  await app.ready();
});

beforeEach(() => {
  lndApiMock.sendPaymentSync.mockReset();
  lndApiMock.sendPaymentSync.mockImplementation(async () =>
    lnrpc.SendResponse.create({ paymentPreimage: Buffer.alloc(32, 1) }),
  );
  lndApiMock.lookupPayment.mockReset();
  lndApiMock.lookupPayment.mockImplementation(async () => "NOT_FOUND");
});

afterAll(async () => {
  await app.close();
});

test("never issues a custodial invoice for an offline on-chain callback", async () => {
  const { alias } = await newUser();
  const response = await app.inject({
    method: "GET",
    url: `/lightning-address/${alias}/send?amount=500000&paymentOption=onchain`,
  });
  expect(response.json()).toEqual({ status: "ERROR", reason: "Unsupported paymentOption" });
  expect(await rowsOf(alias)).toEqual([]);
});

test("never issues a custodial invoice for an offline NIP-57 zap callback", async () => {
  const { alias } = await newUser();
  const nostr = encodeURIComponent(JSON.stringify({ kind: 9734, content: "Zap!", tags: [] }));
  const response = await app.inject({
    method: "GET",
    url: `/lightning-address/${alias}/send?amount=21000&nostr=${nostr}`,
  });
  expect(response.json()).toEqual({
    status: "ERROR",
    reason: `It's not possible to pay ${alias}@example.com at this time.`,
  });
  expect(await rowsOf(alias)).toEqual([]);
});

test("pays a withdrawal once and marks its payments forwarded", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 600);
  await addSettledPayment(alias, 400);

  const { k1, maxWithdrawable } = await getChallenge(code);
  expect(maxWithdrawable).toBe(1_000_000);

  const response = await callback(code, k1, invoice(code, 1000000, "a"));
  expect(response.json()).toEqual({ status: "OK" });
  await flush();

  expect(lndApiMock.sendPaymentSync).toHaveBeenCalledTimes(1);
  // No routing fee unless one is configured.
  expect(lndApiMock.sendPaymentSync.mock.calls[0][2]).toBe(0);
  expect((await rowsOf(alias)).map((row) => row.forwarded)).toEqual([1, 1]);
  expect((await getChallenge(code)).maxWithdrawable).toBe(0);
});

test("two callbacks at once pay one balance once", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 1000);
  lndApiMock.sendPaymentSync.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    return lnrpc.SendResponse.create({ paymentPreimage: Buffer.alloc(32, 1) });
  });

  const first = await getChallenge(code);
  const second = await getChallenge(code);
  const answers = await Promise.all([
    // The same challenge twice, and a second challenge.
    callback(code, first.k1, invoice(code, 1000000, "a")),
    callback(code, first.k1, invoice(code, 1000000, "b")),
    callback(code, second.k1, invoice(code, 1000000, "c")),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 150));

  expect(answers.filter((answer) => answer.json().status === "OK")).toHaveLength(1);
  expect(lndApiMock.sendPaymentSync).toHaveBeenCalledTimes(1);
  expect((await rowsOf(alias)).map((row) => row.forwarded)).toEqual([1]);
});

test("a challenge works once", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 1000);
  const { k1 } = await getChallenge(code);

  // A wrong amount uses the challenge up.
  expect((await callback(code, k1, invoice(code, 999000, "a"))).json()).toMatchObject({
    reason: "Amount mismatch",
  });
  expect((await callback(code, k1, invoice(code, 1000000, "a"))).json()).toMatchObject({
    reason: "Invalid request.",
  });
  expect(lndApiMock.sendPaymentSync).not.toHaveBeenCalled();
  // Nothing stays set aside after a refused withdrawal.
  expect((await rowsOf(alias)).map((row) => row.reservedFor)).toEqual([null]);
});

test("a payment that settles during a withdrawal stays withdrawable", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 1000);
  let finishPayment: () => void = () => undefined;
  lndApiMock.sendPaymentSync.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishPayment = () =>
          resolve(lnrpc.SendResponse.create({ paymentPreimage: Buffer.alloc(32, 1) }));
      }),
  );

  const { k1 } = await getChallenge(code);
  expect((await callback(code, k1, invoice(code, 1000000, "a"))).json()).toEqual({ status: "OK" });
  await flush();
  await addSettledPayment(alias, 700);
  finishPayment();
  await flush();

  expect((await rowsOf(alias)).map((row) => row.forwarded)).toEqual([1, 0]);
  expect((await getChallenge(code)).maxWithdrawable).toBe(700_000);
});

test("a failed withdrawal frees its payments", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 1000);
  lndApiMock.sendPaymentSync.mockImplementationOnce(async () =>
    lnrpc.SendResponse.create({ paymentError: "no_route" }),
  );
  // lnd is asked for the outcome: not known before the payment, failed after.
  lndApiMock.lookupPayment
    .mockImplementationOnce(async () => "NOT_FOUND")
    .mockImplementationOnce(async () => "FAILED");
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);

  const { k1 } = await getChallenge(code);
  expect((await callback(code, k1, invoice(code, 1000000, "a"))).json()).toEqual({ status: "OK" });
  await flush();
  errorSpy.mockRestore();

  expect(await rowsOf(alias)).toEqual([{ forwarded: 0, reservedFor: null }]);
  expect((await getChallenge(code)).maxWithdrawable).toBe(1_000_000);
});

test("a withdrawal with an unknown outcome can't be withdrawn again", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 1000);
  const paymentRequest = invoice(code, 1000000, "unknown");
  const paymentHash = lndApiMock.__paymentHashOf(paymentRequest);
  lndApiMock.sendPaymentSync.mockImplementationOnce(async () => {
    throw new Error("4 DEADLINE_EXCEEDED");
  });
  // Unknown to lnd before the payment; in flight afterwards.
  lndApiMock.lookupPayment
    .mockImplementationOnce(async () => "NOT_FOUND")
    .mockImplementation(async () => "UNKNOWN");
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => undefined);

  const { k1 } = await getChallenge(code);
  expect((await callback(code, k1, paymentRequest)).json()).toEqual({ status: "OK" });
  await flush();

  // The balance is set aside, so a second withdrawal finds nothing to pay.
  expect(await rowsOf(alias)).toEqual([{ forwarded: 0, reservedFor: paymentHash }]);
  const retry = await getChallenge(code);
  expect(retry.maxWithdrawable).toBe(0);
  expect((await callback(code, retry.k1, invoice(code, 1000000, "again"))).json()).toMatchObject({
    status: "ERROR",
  });
  expect(lndApiMock.sendPaymentSync).toHaveBeenCalledTimes(1);

  // Later lnd reports that the payment went through.
  lndApiMock.lookupPayment.mockImplementation(async () => "SUCCEEDED");
  expect((await getChallenge(code)).maxWithdrawable).toBe(0);
  errorSpy.mockRestore();
  warnSpy.mockRestore();
  expect(await rowsOf(alias)).toEqual([{ forwarded: 1, reservedFor: paymentHash }]);
});

test("refuses an invoice lnd has already paid, and one used before", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 1000);

  lndApiMock.lookupPayment.mockImplementationOnce(async () => "SUCCEEDED");
  let challenge = await getChallenge(code);
  expect((await callback(code, challenge.k1, invoice(code, 1000000, "paid"))).json()).toMatchObject(
    {
      reason: "This invoice is already paid.",
    },
  );
  expect(lndApiMock.sendPaymentSync).not.toHaveBeenCalled();

  challenge = await getChallenge(code);
  expect((await callback(code, challenge.k1, invoice(code, 1000000, "x"))).json()).toEqual({
    status: "OK",
  });
  await flush();
  await addSettledPayment(alias, 1000);
  challenge = await getChallenge(code);
  expect((await callback(code, challenge.k1, invoice(code, 1000000, "x"))).json()).toMatchObject({
    reason: "This invoice was used for an earlier withdrawal.",
  });
  expect(lndApiMock.sendPaymentSync).toHaveBeenCalledTimes(1);
});

test("a settle event that arrives again doesn't make a payment withdrawable again", async () => {
  const { alias, code } = await newUser();
  const paymentRequest = await addSettledPayment(alias, 1000);
  const { k1 } = await getChallenge(code);
  expect((await callback(code, k1, invoice(code, 1000000, "a"))).json()).toEqual({ status: "OK" });
  await flush();

  lndApiMock.__invoicesStream.emit(
    "data",
    lnrpc.Invoice.encode({
      paymentRequest,
      settled: true,
      amtPaid: Long.fromNumber(1000),
    }).finish(),
  );
  await flush();

  expect((await rowsOf(alias)).map((row) => row.forwarded)).toEqual([1]);
  expect((await getChallenge(code)).maxWithdrawable).toBe(0);
});

test("a new invoice subscription starts after the last settled invoice seen", async () => {
  const { alias, code } = await newUser();
  const db = await getDb();
  const send = await app.inject({
    method: "GET",
    url: `/lightning-address/${alias}/send?amount=2000000`,
  });
  const subscribeMock = (lndApiMock as any).subscribeInvoices as jest.Mock;

  lndApiMock.__invoicesStream.emit(
    "data",
    lnrpc.Invoice.encode({
      paymentRequest: send.json().pr,
      settled: true,
      settleIndex: Long.fromNumber(41, true),
    }).finish(),
  );
  await flush();
  expect((await getChallenge(code)).maxWithdrawable).toBe(2_000_000);
  const stored = await db.get("SELECT value FROM serviceState WHERE name = 'invoiceSettleIndex'");
  expect(stored.value).toBe("41");

  // The stream fails; the new subscription asks for what settled after 41.
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const callsBefore = subscribeMock.mock.calls.length;
  lndApiMock.__invoicesStream.emit("error", new Error("14 UNAVAILABLE"));
  await new Promise((resolve) => setTimeout(resolve, 1100));
  errorSpy.mockRestore();

  expect(subscribeMock.mock.calls.length).toBe(callsBefore + 1);
  expect(String(subscribeMock.mock.calls.at(-1)![1])).toBe("41");
});

test("<pubkey>@domain is forwarding only: no invoice while the wallet is offline", async () => {
  const { alias, code, pubkey } = await newUser();
  const db = await getDb();
  const invoicesBefore = lndApiMock.addInvoice.mock.calls.length;
  const unavailable = {
    status: "ERROR",
    reason: `It's not possible to pay ${pubkey}@example.com at this time.`,
  };

  const lnurlp = await app.inject({ method: "GET", url: `/.well-known/lnurlp/${pubkey}` });
  expect(lnurlp.json()).toEqual(unavailable);
  const send = await app.inject({
    method: "GET",
    url: `/lightning-address/${pubkey}/send?amount=5000000`,
  });
  expect(send.json()).toEqual(unavailable);

  expect(lndApiMock.addInvoice.mock.calls.length).toBe(invoicesBefore);
  const rows = await db.all("SELECT 1 FROM payment WHERE userAlias IN (?, ?)", alias, pubkey);
  expect(rows).toHaveLength(0);
  expect((await getChallenge(code)).maxWithdrawable).toBe(0);
});

test("the alias is paid into custody while the wallet is offline", async () => {
  const { alias, code } = await newUser();

  const lnurlp = await app.inject({ method: "GET", url: `/.well-known/lnurlp/${alias}` });
  expect(lnurlp.json()).toMatchObject({ tag: "payRequest" });
  const send = await app.inject({
    method: "GET",
    url: `/lightning-address/${alias}/send?amount=5000000`,
  });
  const paymentRequest = send.json().pr;
  // The invoice expires after an hour.
  expect(lndApiMock.addInvoice.mock.calls.at(-1)![3]).toBe(3600);

  lndApiMock.__invoicesStream.emit(
    "data",
    lnrpc.Invoice.encode({ paymentRequest, settled: true }).finish(),
  );
  await flush();
  expect((await getChallenge(code)).maxWithdrawable).toBe(5_000_000);
});

test("limits the amount and the number of unpaid invoices per user", async () => {
  const { alias } = await newUser();
  const db = await getDb();

  const tooMuch = await app.inject({
    method: "GET",
    url: `/lightning-address/${alias}/send?amount=1000001000`,
  });
  expect(tooMuch.statusCode).toBe(400);

  for (let i = 0; i < 100; i++) {
    await db.run(
      `INSERT INTO payment (paymentRequest, userAlias, amountSat, settled, forwarded, createdAt)
      VALUES (?, ?, 1, 0, 0, ?)`,
      `lnbc-open-${alias}-${i}`,
      alias,
      Date.now(),
    );
  }
  const invoicesBefore = lndApiMock.addInvoice.mock.calls.length;
  const refused = await app.inject({
    method: "GET",
    url: `/lightning-address/${alias}/send?amount=1000`,
  });
  expect(refused.statusCode).toBe(429);
  expect(lndApiMock.addInvoice.mock.calls.length).toBe(invoicesBefore);
});

test("an expired challenge is refused", async () => {
  const { alias, code } = await newUser();
  await addSettledPayment(alias, 1000);
  const { k1 } = await getChallenge(code);

  const realNow = Date.now();
  const nowSpy = jest.spyOn(Date, "now").mockReturnValue(realNow + 10 * 60 * 1000 + 1);
  const response = await callback(code, k1, invoice(code, 1000000, "a"));
  nowSpy.mockRestore();

  expect(response.json()).toMatchObject({ reason: "Invalid request." });
  expect(lndApiMock.sendPaymentSync).not.toHaveBeenCalled();
});
