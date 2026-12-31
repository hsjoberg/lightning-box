import { FastifyInstance } from "fastify";

jest.mock("../config/config", () => ({
  __esModule: true,
  default: {
    env: "test",
    serverHost: "127.0.0.1:8080",
    domain: "example.com",
    domainUrl: "https://example.com",
    backend: "lnd",
    singlePaymentForwardWithdrawLimit: 5,
    disableCustodial: true,
  },
}));

import build from "../src/app";
import getDb from "../src/db/db";
import { createUser } from "../src/db/user";
import { lnrpc } from "../src/proto";

let app: FastifyInstance;

beforeAll(async () => {
  app = await build();
  await app.ready();

  const db = await getDb();
  expect(await createUser(db, { alias: "alice", pubkey: "02".repeat(33) })).toBe(true);
});

test('requests the "/getInfo" route', async () => {
  const response = await app.inject({
    method: "GET",
    url: "/getInfo",
  });

  expect(response.statusCode).toBe(200);
  // Only public node information, not lnd's version, sync state or features.
  expect(response.json()).toEqual({
    identityPubkey: "abc",
    alias: "lightning-box",
    uris: ["abc@127.0.0.1:9735"],
  });
});

test("does not expose custodial withdrawal routes when disabled", async () => {
  const response = await app.inject({
    method: "GET",
    url: "/withdraw/anything",
  });

  expect(response.statusCode).toBe(404);
});

test("rejects malformed LNURL-pay amounts", async () => {
  const response = await app.inject({
    method: "GET",
    url: "/lightning-address/alice/send?amount=1000junk",
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toEqual({ status: "ERROR", reason: "Invalid amount." });
});

test("accepts a valid signed user request only once", async () => {
  const message = JSON.stringify({
    nonce: "one-time-request",
    endpoint: "/user/get-user",
    timestamp: Math.floor(Date.now() / 1000),
    data: {},
  });
  const payload = { message, signature: "valid-signature" };

  const firstResponse = await app.inject({ method: "POST", url: "/user/get-user", payload });
  expect(firstResponse.statusCode).toBe(200);
  expect(firstResponse.json()).toMatchObject({ status: "OK", user: { alias: "alice" } });

  const replayResponse = await app.inject({ method: "POST", url: "/user/get-user", payload });
  expect(replayResponse.statusCode).toBe(400);
  expect(replayResponse.json()).toMatchObject({
    status: "ERROR",
    reason: "Request has already been used.",
  });
});

test("rejects a failed LND signature verification", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
    __verifyMessageSetValidSig: (valid: boolean) => void;
  };
  lndApiMock.__verifyMessageSetValidSig(false);

  const response = await app.inject({
    method: "POST",
    url: "/user/get-user",
    payload: {
      message: JSON.stringify({
        nonce: "invalid-signature",
        endpoint: "/user/get-user",
        timestamp: Math.floor(Date.now() / 1000),
        data: {},
      }),
      signature: "invalid-signature",
    },
  });

  lndApiMock.__verifyMessageSetValidSig(true);
  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({ status: "ERROR", reason: "Invalid signature." });
});

test("forwards the LNURL-pay request to a connected wallet and returns its answer", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
    sendCustomMessage: jest.Mock;
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const alicePubkey = "02".repeat(33);
  lndApiMock.sendCustomMessage.mockClear();

  const pending = app
    .inject({ method: "GET", url: "/.well-known/lnurlp/alice" })
    .then((response) => response);

  const start = Date.now();
  while (lndApiMock.sendCustomMessage.mock.calls.length === 0 && Date.now() - start < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const forwarded = JSON.parse(lndApiMock.sendCustomMessage.mock.calls.at(-1)![3]);
  expect(forwarded).toMatchObject({
    request: "LNURLPAY_REQUEST1",
    metadata: { supportsPaymentOptions: true },
  });

  lndApiMock.__customMessagesStream.emit(
    "data",
    lnrpc.CustomMessage.encode({
      peer: Buffer.from(alicePubkey, "hex"),
      type: 32768 + 691,
      data: Buffer.from(
        JSON.stringify({
          id: forwarded.id,
          request: "LNURLPAY_REQUEST1_RESPONSE",
          data: { tag: "payRequest", minSendable: 1000, maxSendable: 9_000_000_000 },
        }),
      ),
    }).finish(),
  );

  const response = await pending;
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    tag: "payRequest",
    minSendable: 1000,
    maxSendable: 9_000_000_000,
    // The callback always points back at Lightning Box.
    callback: "https://example.com/lightning-address/alice/send",
  });
});

test("forwards an amount above the custodial limit to the wallet", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
    sendCustomMessage: jest.Mock;
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const alicePubkey = "02".repeat(33);
  const amountMsat = 5_000_000_000; // 5,000,000 sat; the wallet sets its own limits
  lndApiMock.sendCustomMessage.mockClear();

  const pending = app
    .inject({ method: "GET", url: `/lightning-address/alice/send?amount=${amountMsat}` })
    .then((response) => response);

  const start = Date.now();
  while (lndApiMock.sendCustomMessage.mock.calls.length === 0 && Date.now() - start < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const [, pubkey, , payload] = lndApiMock.sendCustomMessage.mock.calls.at(-1)!;
  const forwarded = JSON.parse(payload);
  expect(pubkey).toBe(alicePubkey);
  expect(forwarded).toMatchObject({ request: "LNURLPAY_REQUEST2", data: { amount: amountMsat } });

  // The wallet answers with its invoice.
  lndApiMock.__customMessagesStream.emit(
    "data",
    lnrpc.CustomMessage.encode({
      peer: Buffer.from(alicePubkey, "hex"),
      type: 32768 + 691,
      data: Buffer.from(
        JSON.stringify({
          id: forwarded.id,
          request: "LNURLPAY_REQUEST2_RESPONSE",
          data: { pr: "lnbc1test", routes: [] },
        }),
      ),
    }).finish(),
  );

  const response = await pending;
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ pr: "lnbc1test", routes: [] });
});

const LNURL_FORWARD_TYPE = 32768 + 691;

function customMessage(fromPubkey: string, body: unknown) {
  return lnrpc.CustomMessage.encode({
    peer: Buffer.from(fromPubkey, "hex"),
    type: LNURL_FORWARD_TYPE,
    data: Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
  }).finish();
}

/** Starts a request that is forwarded to alice and returns what was sent to her. */
async function startForwardedRequest(url: string) {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as { sendCustomMessage: jest.Mock };
  const callsBefore = lndApiMock.sendCustomMessage.mock.calls.length;
  const pending = app.inject({ method: "GET", url }).then((response) => response);
  const start = Date.now();
  while (
    lndApiMock.sendCustomMessage.mock.calls.length === callsBefore &&
    Date.now() - start < 2000
  ) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const forwarded = JSON.parse(lndApiMock.sendCustomMessage.mock.calls.at(-1)![3]);
  return { pending, forwarded };
}

test("forwards paymentOption and payer data and passes wallet replies through unchanged", async () => {
  const mock = jest.requireMock("../src/utils/lnd-api") as {
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const payerdata = '{ "name": "Alice" }';
  const query = new URLSearchParams({
    amount: "500000",
    comment: "hi",
    payerdata,
    paymentOption: "onchain",
  });
  const destination = { status: "OK", paymentOption: "onchain", paymentDestination: "bcrt1qtest" };
  for (const data of [destination, { pr: "lnbc1test" }]) {
    const { pending, forwarded } = await startForwardedRequest(
      `/lightning-address/alice/send?${query}`,
    );
    expect(forwarded.data).toEqual({
      amount: 500000,
      comment: "hi",
      payerdata,
      paymentOption: "onchain",
    });
    mock.__customMessagesStream.emit(
      "data",
      customMessage("02".repeat(33), {
        id: forwarded.id,
        request: "LNURLPAY_REQUEST2_RESPONSE",
        data,
      }),
    );
    expect((await pending).json()).toEqual(data);
  }
});

test("forwards NIP-57 nostr zap metadata and callback parameters to connected wallets", async () => {
  const mock = jest.requireMock("../src/utils/lnd-api") as {
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const nostrPubkey = "ab".repeat(32);

  // Step 1: wallet advertises allowsNostr + nostrPubkey
  const step1 = await startForwardedRequest("/.well-known/lnurlp/alice");
  mock.__customMessagesStream.emit(
    "data",
    customMessage("02".repeat(33), {
      id: step1.forwarded.id,
      request: "LNURLPAY_REQUEST1_RESPONSE",
      data: {
        tag: "payRequest",
        minSendable: 1000,
        maxSendable: 100_000_000,
        allowsNostr: true,
        nostrPubkey,
      },
    }),
  );
  const metaResponse = await step1.pending;
  expect(metaResponse.statusCode).toBe(200);
  expect(metaResponse.json()).toEqual({
    tag: "payRequest",
    minSendable: 1000,
    maxSendable: 100_000_000,
    allowsNostr: true,
    nostrPubkey,
    callback: "https://example.com/lightning-address/alice/send",
  });

  // Step 2: nostr + lnurl query params are forwarded verbatim to the wallet
  const nostr = JSON.stringify({
    kind: 9734,
    content: "Zap!",
    tags: [["p", nostrPubkey], ["amount", "21000"]],
  });
  const lnurl = "lnurl1dp68gurn8ghj7um5v93kketj9ehx2amn9uh8wetvdskkkmn0wahz7mrww4excup0dajx2mrv92x9xp";
  const query = new URLSearchParams({
    amount: "21000",
    nostr,
    lnurl,
  });
  const step2 = await startForwardedRequest(`/lightning-address/alice/send?${query}`);
  expect(step2.forwarded.data).toEqual({
    amount: 21000,
    nostr,
    lnurl,
  });
  mock.__customMessagesStream.emit(
    "data",
    customMessage("02".repeat(33), {
      id: step2.forwarded.id,
      request: "LNURLPAY_REQUEST2_RESPONSE",
      data: { pr: "lnbc210n1zapinvoice", routes: [] },
    }),
  );
  const invoiceResponse = await step2.pending;
  expect(invoiceResponse.statusCode).toBe(200);
  expect(invoiceResponse.json()).toEqual({ pr: "lnbc210n1zapinvoice", routes: [] });
});

test("rejects empty or oversized NIP-57 nostr and lnurl parameters", async () => {
  const emptyNostr = await app.inject({
    method: "GET",
    url: "/lightning-address/alice/send?amount=21000&nostr=",
  });
  expect(emptyNostr.statusCode).toBe(400);
  expect(emptyNostr.json()).toEqual({ status: "ERROR", reason: "Invalid nostr zap request." });

  const oversizedNostr = await app.inject({
    method: "GET",
    url: `/lightning-address/alice/send?amount=21000&nostr=${"a".repeat(16_385)}`,
  });
  expect(oversizedNostr.statusCode).toBe(400);
  expect(oversizedNostr.json()).toEqual({ status: "ERROR", reason: "Invalid nostr zap request." });

  const emptyLnurl = await app.inject({
    method: "GET",
    url: "/lightning-address/alice/send?amount=21000&lnurl=",
  });
  expect(emptyLnurl.statusCode).toBe(400);
  expect(emptyLnurl.json()).toEqual({ status: "ERROR", reason: "Invalid lnurl." });
});

test("ignores custom messages from peers that were not asked anything", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const alicePubkey = "02".repeat(33);
  const strangerPubkey = "03".repeat(33);
  const { pending, forwarded } = await startForwardedRequest("/.well-known/lnurlp/alice");

  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const logSpy = jest.spyOn(console, "log").mockImplementation(() => undefined);
  const parseSpy = jest.spyOn(JSON, "parse");
  // A stranger answers alice's request, and sends something that isn't JSON.
  lndApiMock.__customMessagesStream.emit(
    "data",
    customMessage(strangerPubkey, {
      id: forwarded.id,
      request: "LNURLPAY_REQUEST1_RESPONSE",
      data: { tag: "payRequest", note: "x".repeat(60_000) },
    }),
  );
  lndApiMock.__customMessagesStream.emit("data", customMessage(strangerPubkey, "not json"));
  await new Promise((resolve) => setTimeout(resolve, 20));

  // Neither parsed nor logged.
  expect(parseSpy).not.toHaveBeenCalled();
  expect(errorSpy).not.toHaveBeenCalled();
  expect(logSpy).not.toHaveBeenCalled();
  parseSpy.mockRestore();
  errorSpy.mockRestore();
  logSpy.mockRestore();

  // The request is still open for alice's own answer.
  lndApiMock.__customMessagesStream.emit(
    "data",
    customMessage(alicePubkey, {
      id: forwarded.id,
      request: "LNURLPAY_REQUEST1_RESPONSE",
      data: { tag: "payRequest" },
    }),
  );
  const response = await pending;
  expect(response.json()).toMatchObject({ tag: "payRequest" });
});

test("passes on a wallet's answer only when it is an object", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const { pending, forwarded } = await startForwardedRequest(
    "/lightning-address/alice/send?amount=1000",
  );

  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  lndApiMock.__customMessagesStream.emit(
    "data",
    customMessage("02".repeat(33), {
      id: forwarded.id,
      request: "LNURLPAY_REQUEST2_RESPONSE",
      data: "<html><script>alert(1)</script></html>",
    }),
  );
  const response = await pending;
  errorSpy.mockRestore();

  expect(response.headers["content-type"]).toContain("application/json");
  expect(response.json()).toEqual({
    status: "ERROR",
    reason: "It's not possible to pay alice@example.com at this time.",
  });
});

test("limits how many requests wait for one wallet", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
    sendCustomMessage: jest.Mock;
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const waiting = [];
  for (let i = 0; i < 10; i++) {
    waiting.push(await startForwardedRequest("/lightning-address/alice/send?amount=1000"));
  }

  const callsBefore = lndApiMock.sendCustomMessage.mock.calls.length;
  const refused = await app.inject({
    method: "GET",
    url: "/lightning-address/alice/send?amount=1000",
  });
  expect(refused.statusCode).toBe(429);
  expect(refused.json()).toMatchObject({ status: "ERROR" });
  // Nothing was sent to the wallet for it.
  expect(lndApiMock.sendCustomMessage.mock.calls.length).toBe(callsBefore);

  for (const { pending, forwarded } of waiting) {
    lndApiMock.__customMessagesStream.emit(
      "data",
      customMessage("02".repeat(33), {
        id: forwarded.id,
        request: "LNURLPAY_REQUEST2_RESPONSE",
        data: { pr: "lnbc1test", routes: [] },
      }),
    );
    expect((await pending).json()).toEqual({ pr: "lnbc1test", routes: [] });
  }
});

test("answers with an LNURL error when the wallet can't be reached", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as { sendCustomMessage: jest.Mock };
  lndApiMock.sendCustomMessage.mockImplementationOnce(async () => {
    throw new Error("5 NOT_FOUND: peer is not connected");
  });
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const response = await app.inject({ method: "GET", url: "/.well-known/lnurlp/alice" });
  errorSpy.mockRestore();

  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    status: "ERROR",
    reason: "It's not possible to pay alice@example.com at this time.",
  });
});

test("keeps lnd's error text out of the answer", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as { checkPeerConnected: jest.Mock };
  lndApiMock.checkPeerConnected.mockImplementationOnce(async () => {
    const error: any = new Error(
      "8 RESOURCE_EXHAUSTED: Received message larger than max (5242880 vs 4194304)",
    );
    error.code = 8;
    throw error;
  });
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const response = await app.inject({ method: "GET", url: "/.well-known/lnurlp/alice" });
  expect(errorSpy).toHaveBeenCalled();
  errorSpy.mockRestore();

  expect(response.statusCode).toBe(500);
  expect(response.json()).toEqual({ status: "ERROR", reason: "Internal error." });
});

test("survives an error on the custom message stream", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as {
    __customMessagesStream: NodeJS.EventEmitter;
  };
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
  // Without a listener this throws and, in production, ends the process.
  expect(() =>
    lndApiMock.__customMessagesStream.emit("error", new Error("14 UNAVAILABLE")),
  ).not.toThrow();
  errorSpy.mockRestore();
});

test("refuses a signed request with non-ASCII characters", async () => {
  const response = await app.inject({
    method: "POST",
    url: "/user/get-user",
    payload: {
      // "\u0161" has the same low byte as "a".
      message: JSON.stringify({
        nonce: "\u0161bc",
        endpoint: "/user/get-user",
        timestamp: Math.floor(Date.now() / 1000),
        data: {},
      }),
      signature: "valid-signature",
    },
  });

  expect(response.statusCode).toBe(400);
  expect(response.json()).toMatchObject({ status: "ERROR", reason: "Invalid request." });
});

test("a request dated ahead can't be used again while it is still valid", async () => {
  const base = Math.floor(Date.now() / 1000) * 1000;
  const payload = {
    message: JSON.stringify({
      nonce: "dated-ahead",
      endpoint: "/user/get-user",
      timestamp: base / 1000 + 30,
      data: {},
    }),
    signature: "valid-signature",
  };
  const nowSpy = jest.spyOn(Date, "now");

  nowSpy.mockReturnValue(base);
  const first = await app.inject({ method: "POST", url: "/user/get-user", payload });
  // The last moment the timestamp is still accepted.
  nowSpy.mockReturnValue(base + 60_999);
  const again = await app.inject({ method: "POST", url: "/user/get-user", payload });
  nowSpy.mockRestore();

  expect(first.statusCode).toBe(200);
  expect(again.statusCode).toBe(400);
  expect(again.json()).toMatchObject({ reason: "Request has already been used." });
});

test("refuses to register a reserved alias", async () => {
  const lndApiMock = jest.requireMock("../src/utils/lnd-api") as { verifyMessage: unknown };
  const verifySpy = jest
    .spyOn(lndApiMock as any, "verifyMessage")
    .mockImplementation(async () =>
      lnrpc.VerifyMessageResponse.create({ valid: true, pubkey: "03".repeat(33) }),
    );

  const register = (name: string) =>
    app.inject({
      method: "POST",
      url: "/user/register",
      payload: {
        message: JSON.stringify({
          nonce: `register-${name}`,
          endpoint: "/user/register",
          timestamp: Math.floor(Date.now() / 1000),
          data: { name },
        }),
        signature: "valid-signature",
      },
    });

  for (const name of ["support", "Admin", "blixt"]) {
    const response = await register(name);
    expect(response.statusCode).toBe(400);
    expect(response.json().reason).toContain("reserved");
  }

  const allowed = await register("carol");
  verifySpy.mockRestore();
  expect(allowed.statusCode).toBe(200);
  expect(allowed.json()).toMatchObject({ status: "OK", user: { alias: "carol" } });
});

test("atomically prevents a pubkey from registering twice", async () => {
  const db = await getDb();
  expect(await createUser(db, { alias: "bob", pubkey: "02".repeat(33) })).toBe(false);
});

test("rate limits clients behind the loopback reverse proxy", async () => {
  const responses = [];
  for (let requestNumber = 0; requestNumber < 121; requestNumber++) {
    responses.push(
      await app.inject({
        method: "GET",
        url: "/getInfo",
        headers: { "x-forwarded-for": "203.0.113.10" },
      }),
    );
  }

  expect(responses.filter((response) => response.statusCode === 429)).toHaveLength(1);
});

afterAll(async () => {
  await app.close();
});
