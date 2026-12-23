import { Client, Metadata, status } from "@grpc/grpc-js";
import Long from "long";

import { hexToUint8Array, stringToUint8Array } from "./common";
import { lnrpc, routerrpc } from "../proto";
import { grpcMakeUnaryRequest } from "./grpc";

export async function addInvoice(
  lightning: Client,
  amountMsat: number,
  descriptionHash: Uint8Array,
  expirySeconds?: number,
) {
  const addInvoiceRequest = lnrpc.Invoice.encode({
    valueMsat: Long.fromValue(amountMsat),
    descriptionHash,
    ...(expirySeconds ? { expiry: Long.fromValue(expirySeconds) } : {}),
  }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.AddInvoiceResponse>(
    lightning,
    "/lnrpc.Lightning/AddInvoice",
    addInvoiceRequest,
    lnrpc.AddInvoiceResponse.decode,
  );
  return response;
}

/**
 * Subscribes to invoice updates. With a `settleIndex` above zero, lnd first
 * sends every invoice that settled after it, so nothing is missed while the
 * subscription was down.
 */
export function subscribeInvoices(lightning: Client, settleIndex?: Long) {
  const request = lnrpc.InvoiceSubscription.encode(
    settleIndex && settleIndex.greaterThan(0) ? { settleIndex } : {},
  ).finish();
  return lightning.makeServerStreamRequest(
    "/lnrpc.Lightning/SubscribeInvoices",
    (arg: any) => arg,
    (arg) => arg,
    request,
    new Metadata(),
    undefined,
  );
}

export async function decodePayReq(lightning: Client, payReq: string) {
  const decodePayReqRequest = lnrpc.PayReqString.encode({
    payReq,
  }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.PayReq>(
    lightning,
    "/lnrpc.Lightning/DecodePayReq",
    decodePayReqRequest,
    lnrpc.PayReq.decode,
  );
  return response;
}

// lnd gives up on a SendPaymentSync payment after 60 seconds by default.
const SEND_PAYMENT_TIMEOUT_MS = 120_000;

/**
 * Pays an invoice. `feeLimitMsat` is always sent: without it lnd allows 5% of
 * the amount (100% up to 1,000 sat), and whoever supplies the invoice also
 * chooses its route hints, so they could collect that fee themselves.
 */
export async function sendPaymentSync(
  lightning: Client,
  paymentRequest: string,
  feeLimitMsat: number,
) {
  const sendPaymentSyncRequest = lnrpc.SendRequest.encode({
    paymentRequest,
    feeLimit: { fixedMsat: Long.fromValue(feeLimitMsat) },
  }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.SendResponse>(
    lightning,
    "/lnrpc.Lightning/SendPaymentSync",
    sendPaymentSyncRequest,
    lnrpc.SendResponse.decode,
    { deadline: Date.now() + SEND_PAYMENT_TIMEOUT_MS },
  );
  return response;
}

export type PaymentOutcome = "SUCCEEDED" | "FAILED" | "NOT_FOUND" | "UNKNOWN";

/**
 * What lnd knows about an outgoing payment.
 *
 * - SUCCEEDED / FAILED: lnd's final outcome.
 * - NOT_FOUND: lnd never started a payment with this hash.
 * - UNKNOWN: still in flight, or lnd could not be asked. Nothing may be
 *   concluded from it.
 */
export function lookupPayment(
  router: Client,
  paymentHash: string,
  timeoutMs = 10_000,
): Promise<PaymentOutcome> {
  return new Promise((resolve) => {
    const request = routerrpc.TrackPaymentRequest.encode({
      paymentHash: hexToUint8Array(paymentHash),
      noInflightUpdates: true,
    }).finish();
    const stream = router.makeServerStreamRequest(
      "/routerrpc.Router/TrackPaymentV2",
      (arg: any) => arg,
      (arg) => arg,
      request,
      new Metadata(),
      { deadline: Date.now() + timeoutMs },
    );

    let done = false;
    const finish = (outcome: PaymentOutcome) => {
      if (done) {
        return;
      }
      done = true;
      resolve(outcome);
      try {
        stream.cancel();
      } catch {
        // Already closed.
      }
    };

    stream.on("data", (data: Uint8Array) => {
      try {
        const payment = lnrpc.Payment.decode(data);
        if (payment.status === lnrpc.Payment.PaymentStatus.SUCCEEDED) {
          finish("SUCCEEDED");
        } else if (payment.status === lnrpc.Payment.PaymentStatus.FAILED) {
          finish("FAILED");
        }
      } catch {
        finish("UNKNOWN");
      }
    });
    stream.on("error", (error: { code?: number }) => {
      finish(error?.code === status.NOT_FOUND ? "NOT_FOUND" : "UNKNOWN");
    });
    stream.on("end", () => finish("UNKNOWN"));
  });
}

export async function getInfo(lightning: Client) {
  const getInfoRequest = lnrpc.GetInfoRequest.encode({}).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.GetInfoResponse>(
    lightning,
    "/lnrpc.Lightning/GetInfo",
    getInfoRequest,
    lnrpc.GetInfoResponse.decode,
  );
  return response;
}

export async function estimateFee(lightning: Client, amount: Long, targetConf: number) {
  const estimateFeeRequest = lnrpc.EstimateFeeRequest.encode({
    AddrToAmount: {
      tb1qsl4hhqs8skzwknqhwjcyyyjepnwmq8tlcd32m3: amount,
      tb1qud0w7nh5qh7azyjj0phssxzxp9zqdk8g0czwv6: Long.fromValue(10000),
    },
    targetConf,
  }).finish();

  const response = await grpcMakeUnaryRequest<lnrpc.EstimateFeeResponse>(
    lightning,
    "lnrpc.Lightning/EstimateFee",
    estimateFeeRequest,
    lnrpc.EstimateFeeResponse.decode,
  );
  return response;
}

export async function signMessage(lightning: Client, message: string) {
  const signMessageRequest = lnrpc.SignMessageRequest.encode({
    msg: stringToUint8Array(message),
  }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.SignMessageResponse>(
    lightning,
    "/lnrpc.Lightning/SignMessage",
    signMessageRequest,
    lnrpc.SignMessageResponse.decode,
  );
  return response;
}

export async function verifyMessage(lightning: Client, message: string, signature: string) {
  const verifyMessageRequest = lnrpc.VerifyMessageRequest.encode({
    msg: stringToUint8Array(message),
    signature: signature,
  }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.VerifyMessageResponse>(
    lightning,
    "/lnrpc.Lightning/VerifyMessage",
    verifyMessageRequest,
    lnrpc.VerifyMessageResponse.decode,
  );
  return response;
}

export async function listPeers(lightning: Client) {
  // Only each peer's latest error: lnd keeps up to 10 per peer, and peers
  // choose their size.
  const listPeersRequest = lnrpc.ListPeersRequest.encode({ latestError: true }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.ListPeersResponse>(
    lightning,
    "/lnrpc.Lightning/ListPeers",
    listPeersRequest,
    lnrpc.ListPeersResponse.decode,
  );
  return response;
}

export async function openChannelSync(
  lightning: Client,
  pubkey: string,
  localFundingAmount: Long,
  pushSat: Long,
  privateChannel: boolean,
  spendUnconfirmed: boolean,
) {
  const openChannelSyncRequest = lnrpc.OpenChannelRequest.encode({
    nodePubkey: hexToUint8Array(pubkey),
    localFundingAmount,
    pushSat,
    targetConf: 1,
    minConfs: 0,
    private: privateChannel,
    spendUnconfirmed,
  }).finish();

  return await grpcMakeUnaryRequest<lnrpc.ChannelPoint>(
    lightning,
    "lnrpc.Lightning/OpenChannelSync",
    openChannelSyncRequest,
    lnrpc.ChannelPoint.decode,
  );
}

export function htlcInterceptor(router: Client) {
  return router.makeBidiStreamRequest(
    "/routerrpc.Router/HtlcInterceptor",
    (arg: any) => arg,
    (arg) => arg,
    new Metadata(),
    undefined,
  );
}

export function subscribeHtlcEvents(router: Client) {
  const request = routerrpc.SubscribeHtlcEventsRequest.encode({}).finish();
  return router.makeServerStreamRequest(
    "/routerrpc.Router/SubscribeHtlcEvents",
    (arg: any) => arg,
    (arg) => arg,
    request,
    new Metadata(),
    undefined,
  );
}

export function subscribeChannelEvents(lightning: Client) {
  const request = lnrpc.ChannelEventSubscription.encode({}).finish();
  return lightning.makeServerStreamRequest(
    "/routerrpc.Lightning/SubscribeChannelEvents",
    (arg: any) => arg,
    (arg) => arg,
    request,
    new Metadata(),
    undefined,
  );
}

/**
 * Wraps a list call so callers within `ttlMs` share one answer. Every
 * LNURL-pay request checks the peer list, and anyone can send those, so the
 * call is shared rather than repeated per request.
 */
export function cachedFor<T>(ttlMs: number, load: (lightning: Client) => Promise<T>) {
  const cache = new WeakMap<Client, { expiresAt: number; value: Promise<T> }>();
  return (lightning: Client, now = Date.now()) => {
    const entry = cache.get(lightning);
    if (entry && entry.expiresAt > now) {
      return entry.value;
    }
    const value = load(lightning);
    cache.set(lightning, { expiresAt: now + ttlMs, value });
    value.catch(() => {
      if (cache.get(lightning)?.value === value) {
        cache.delete(lightning);
      }
    });
    return value;
  };
}

/** ListPeers, shared for up to a second. */
export const listPeersRecent = cachedFor(1000, listPeers);

/** Whether the peer is connected, on a peer list up to a second old. */
export async function checkPeerConnected(lightning: Client, pubkey: string) {
  const listPeersResponse = await listPeersRecent(lightning);
  const seekPeer = listPeersResponse.peers.find((peer) => {
    return peer.pubKey === pubkey;
  });

  return !!seekPeer;
}

export async function pendingChannels(lightning: Client) {
  const pendingChannelsRequest = lnrpc.PendingChannelsRequest.encode({}).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.PendingChannelsResponse>(
    lightning,
    "/lnrpc.Lightning/PendingChannels",
    pendingChannelsRequest,
    lnrpc.PendingChannelsResponse.decode,
  );
  return response;
}

export async function listChannels(lightning: Client, peer?: Uint8Array) {
  const listChannelsRequest = lnrpc.ListChannelsRequest.encode({
    peer,
  }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.ListChannelsResponse>(
    lightning,
    "/lnrpc.Lightning/ListChannels",
    listChannelsRequest,
    lnrpc.ListChannelsResponse.decode,
  );
  return response;
}

export function subscribePeerEvents(lightning: Client) {
  const request = lnrpc.PeerEventSubscription.encode({}).finish();
  return lightning.makeServerStreamRequest(
    "/lnrpc.Lightning/SubscribePeerEvents",
    (arg: any) => arg,
    (arg) => arg,
    request,
    new Metadata(),
    undefined,
  );
}

export async function sendCustomMessage(
  lightning: Client,
  peerPubkey: string,
  type: number,
  dataString: string,
) {
  const sendCustomMessageRequest = lnrpc.SendCustomMessageRequest.encode({
    peer: hexToUint8Array(peerPubkey),
    type,
    data: Buffer.from(dataString, "utf8"),
  }).finish();
  const response = await grpcMakeUnaryRequest<lnrpc.SendCustomMessageResponse>(
    lightning,
    "/lnrpc.Lightning/SendCustomMessage",
    sendCustomMessageRequest,
    lnrpc.SendCustomMessageResponse.decode,
  );
  return response;
}

export function SubscribeCustomMessages(lightning: Client) {
  const request = lnrpc.SubscribeCustomMessagesRequest.encode({}).finish();
  return lightning.makeServerStreamRequest(
    "/lnrpc.Lightning/SubscribeCustomMessages",
    (arg: any) => arg,
    (arg) => arg,
    request,
    new Metadata(),
    undefined,
  );
}
