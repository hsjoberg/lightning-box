import { Client } from "@grpc/grpc-js";
import Long from "long";
import { Stream } from "stream";
import { DuplexMock, BufferWritableMock } from "stream-mock";

import { createHash } from "crypto";

import { lnrpc } from "../../src/proto";
import { stringToUint8Array } from "../../src/utils/common";

export async function getInfo(lightning: Client) {
  const getInfoResponse = lnrpc.GetInfoResponse.create({
    identityPubkey: "abc",
    alias: "lightning-box",
    uris: ["abc@127.0.0.1:9735"],
    version: "0.21.8-beta",
  });
  return getInfoResponse;
}

export async function estimateFee(lightning: Client, amount: Long, targetConf: number) {
  const estimateFeeResponse = lnrpc.EstimateFeeResponse.create({
    feeSat: Long.fromValue(10),
    feerateSatPerByte: Long.fromValue(100),
  });
  return estimateFeeResponse;
}

let verifyMessageValidSig = true;
export const __verifyMessageSetValidSig = (valid: boolean) => (verifyMessageValidSig = valid);
export async function verifyMessage(lightning: Client, message: string, signature: string) {
  const verifyMessageResponse = lnrpc.VerifyMessageResponse.create({
    valid: verifyMessageValidSig,
    pubkey: "02".repeat(33),
  });
  return verifyMessageResponse;
}

export async function listPeers(lightning: Client) {
  const listPeersReponse = lnrpc.ListPeersResponse.create({
    peers: [
      {
        pubKey: "abcdef12345",
      },
    ],
  });
  return listPeersReponse;
}

export const openChannelSync = jest.fn(() => {
  const openChannelSyncResponse = lnrpc.ChannelPoint.create({
    fundingTxidBytes: stringToUint8Array("abcdef"),
    outputIndex: 0,
  });
  return openChannelSyncResponse;
});

export const __htlcInterceptorStream = new DuplexMock();
export function htlcInterceptor(router: Client) {
  return __htlcInterceptorStream;
}

export const __subscribeHtlcEventsStream = new BufferWritableMock();
export function subscribeHtlcEvents(router: Client) {
  return __subscribeHtlcEventsStream;
}

export function subscribeChannelEvents(lightning: Client) {
  return new Stream();
}

export const checkPeerConnected = jest.fn(() => {
  return true;
});

export function subscribePeerEvents(lightning: Client) {
  return new Stream();
}

export const __customMessagesStream = new Stream();
export function SubscribeCustomMessages(lightning: Client) {
  return __customMessagesStream;
}

export const sendCustomMessage = jest.fn(async () => ({}));

// Custodial mode

let invoiceCounter = 0;
export const addInvoice = jest.fn(async () =>
  lnrpc.AddInvoiceResponse.create({ paymentRequest: `lnbc-box-${invoiceCounter++}` }),
);

export const __invoicesStream = new Stream();
export const subscribeInvoices = jest.fn((lightning: Client, settleIndex?: Long) => {
  return __invoicesStream;
});

// A test invoice is written "lntest:<msat>:<label>".
export const __paymentHashOf = (paymentRequest: string) =>
  createHash("sha256").update(paymentRequest).digest("hex");
export const decodePayReq = jest.fn(async (lightning: Client, paymentRequest: string) => {
  const [prefix, msat] = paymentRequest.split(":");
  if (prefix !== "lntest") {
    throw new Error("invalid payment request");
  }
  return lnrpc.PayReq.create({
    paymentHash: __paymentHashOf(paymentRequest),
    numMsat: Long.fromNumber(Number(msat)),
  });
});

export const sendPaymentSync = jest.fn(
  async (lightning: Client, paymentRequest: string, feeLimitMsat: number) =>
    lnrpc.SendResponse.create({ paymentPreimage: Buffer.alloc(32, 1) }),
);

export const lookupPayment = jest.fn(
  async (router: Client, paymentHash: string, timeoutMs?: number): Promise<string> => "NOT_FOUND",
);

export const listChannels = jest.fn(async (lightning: Client, peer?: Uint8Array) =>
  lnrpc.ListChannelsResponse.create({ channels: [{ active: true }] }),
);
