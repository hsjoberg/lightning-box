import { FastifyPluginAsync, FastifyReply } from "fastify";
import { Client } from "@grpc/grpc-js";
import crypto from "crypto";
import { TextDecoder } from "util";

import {
  addInvoice,
  checkPeerConnected,
  sendCustomMessage,
  SubscribeCustomMessages,
} from "../utils/lnd-api";
import { countUnsettledPaymentsSince, createPayment } from "../db/payment";
import { getUserByAlias, getUserByPubkey, IUserDB } from "../db/user";
import { MSAT } from "../utils/constants";
import getDb from "../db/db";
import config from "../../config/config";
import { lnrpc } from "../proto";
import { bytesToHexString } from "../utils/common";
import { subscribeWithReconnect } from "../utils/reconnecting-stream";

interface IForwardingRequest {
  response: FastifyReply;
  // Lowercase hex, as lnd reports the sender of a custom message.
  pubkey: string;
  alias: string;
  expectedResponse: ForwardResponseType;
  timeout: ReturnType<typeof setTimeout>;
}

let lnurlPayForwardingRequestCounter = 0;
const lnurlPayForwardingRequests = new Map<number, IForwardingRequest>();
// How many requests each wallet has yet to answer. A custom message from a
// peer that is not in here is dropped before its data is looked at.
const pendingRequestsPerPubkey = new Map<string, number>();
const forwardsPerPubkeyThisMinute = new Map<string, { windowStart: number; count: number }>();

const LnurlPayRequestLNP2PType = 32768 + 691;
const MIN_SENDABLE_MSAT = 1 * MSAT;
const MAX_SENDABLE_MSAT = 1_000_000 * MSAT;
const MAX_COMMENT_LENGTH = 144;
// Keep forwarded NIP-57 zap request payloads safely below the 65 KB LNP2P custom message limit.
const MAX_NOSTR_ZAP_REQUEST_BYTES = 16_384;
const MAX_LNURL_PARAM_BYTES = 2048;

const FORWARDING_TIMEOUT_MS = 30 * 1000;
// Limits per recipient. Each forwarded callback makes the wallet, usually a
// phone, create an invoice, and anyone can send them.
const MAX_PENDING_FORWARDS_PER_RECIPIENT = 10;
const MAX_FORWARDS_PER_RECIPIENT_PER_MINUTE = 60;

// Custodial invoices. Anyone can ask for them, so the open ones are limited
// per recipient and expire after an hour.
const CUSTODIAL_INVOICE_EXPIRY_SECONDS = 60 * 60;
const MAX_UNSETTLED_CUSTODIAL_INVOICES_PER_HOUR = 100;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

type ForwardRequestType = "LNURLPAY_REQUEST1" | "LNURLPAY_REQUEST2";
type ForwardResponseType = "LNURLPAY_REQUEST1_RESPONSE" | "LNURLPAY_REQUEST2_RESPONSE";

interface ILnurlPayForwardP2PMessage {
  id: number;
  request: ForwardRequestType | ForwardResponseType;
  data: any;
  metadata?: any;
}

const Pay = async function (app, { lightning, router }) {
  const db = await getDb();

  // This is used for LNURL-pay forwarding to the wallet
  const stopCustomMessages = subscribeWithReconnect(
    () => SubscribeCustomMessages(lightning),
    customMessageHandler,
    { name: "SubscribeCustomMessages" },
  );
  app.addHook("onClose", async () => stopCustomMessages());

  app.get<{
    Params: {
      username: string;
    };
  }>("/.well-known/lnurlp/:username", async (request, response) => {
    const username = request.params.username;
    const user = (await getUserByAlias(db, username)) ?? (await getUserByPubkey(db, username));
    if (!user) {
      response.code(400);
      return {
        status: "ERROR",
        reason: `The recipient ${username}@${config.domain} does not exist.`,
      };
    }

    // If the peer is connected, forward the LNURL-pay request via LN P2P.
    if (await checkPeerConnected(lightning, user.pubkey)) {
      return forwardToWallet(lightning, user, username, response, "LNURLPAY_REQUEST1", null);
    } else if (!takesCustody(user, username)) {
      return {
        status: "ERROR",
        reason: `It's not possible to pay ${username}@${config.domain} at this time.`,
      };
    }

    return {
      tag: "payRequest",
      callback: `${config.domainUrl}/lightning-address/${username}/send`,
      minSendable: MIN_SENDABLE_MSAT,
      maxSendable: MAX_SENDABLE_MSAT,
      metadata: JSON.stringify(constructLnUrlPayMetaData(username, config.domain)),
      commentAllowed: MAX_COMMENT_LENGTH,
    };
  });

  app.get<{
    Params: {
      username: string;
    };
    Querystring: ILnUrlPayParams;
  }>("/lightning-address/:username/send", async (request, response) => {
    try {
      const username = request.params.username;
      const user = (await getUserByAlias(db, username)) ?? (await getUserByPubkey(db, username));
      if (!user) {
        response.code(400);
        return {
          status: "ERROR",
          reason: `The recipient ${username}@${config.domain} does not exist.`,
        };
      }

      const { amount, comment, payerData, paymentOption, nostr, lnurl } =
        parseSendTextCallbackQueryParams(request.query);

      // Forwarded requests go to the wallet, which enforces the limits it
      // advertised itself (minSendable, maxSendable, commentAllowed).
      if (await checkPeerConnected(lightning, user.pubkey)) {
        return forwardToWallet(lightning, user, username, response, "LNURLPAY_REQUEST2", {
          amount,
          comment,
          payerdata: payerData,
          paymentOption,
          nostr,
          lnurl,
        });
      } else if (paymentOption !== undefined && paymentOption !== "lightning") {
        return { status: "ERROR", reason: "Unsupported paymentOption" };
      } else if (nostr !== undefined || !takesCustody(user, username)) {
        return unavailable(username);
      }

      // Lightning Box takes this payment itself, so its own limits apply.
      if (amount < MIN_SENDABLE_MSAT || amount > MAX_SENDABLE_MSAT) {
        throw new InvalidLnurlPayRequestError(
          `Amount must be between ${MIN_SENDABLE_MSAT} and ${MAX_SENDABLE_MSAT} millisatoshi.`,
        );
      }
      if (comment && comment.length > MAX_COMMENT_LENGTH) {
        throw new InvalidLnurlPayRequestError(
          `Comment cannot be larger than ${MAX_COMMENT_LENGTH} characters.`,
        );
      }

      const now = Date.now();
      const openInvoices = await countUnsettledPaymentsSince(
        db,
        user.alias,
        now - CUSTODIAL_INVOICE_EXPIRY_SECONDS * 1000,
      );
      if (openInvoices >= MAX_UNSETTLED_CUSTODIAL_INVOICES_PER_HOUR) {
        response.code(429);
        return {
          status: "ERROR",
          reason: `Too many unpaid invoices for ${username}@${config.domain}. Try again later.`,
        };
      }

      const invoice = await addInvoice(
        lightning,
        amount,
        crypto
          .createHash("sha256")
          .update(JSON.stringify(constructLnUrlPayMetaData(username, config.domain)))
          .digest(),
        CUSTODIAL_INVOICE_EXPIRY_SECONDS,
      );

      await createPayment(db, {
        paymentRequest: invoice.paymentRequest,
        paymentRequestForward: null,
        userAlias: user.alias,
        amountSat: amount / MSAT,
        forwarded: 0,
        settled: 0,
        comment: comment ?? null,
        createdAt: now,
      });

      return {
        pr: invoice.paymentRequest,
        paymentOption,
        successAction: null,
        disposable: true,
      };
    } catch (error: unknown) {
      const invalidRequest = error instanceof InvalidLnurlPayRequestError;
      if (!invalidRequest) {
        console.error("Unable to process LNURL-pay callback", error);
      }
      response.code(invalidRequest ? 400 : 500);
      return {
        status: "ERROR",
        reason: invalidRequest ? error.message : "Unable to process payment request.",
      };
    }
  });
} as FastifyPluginAsync<{ lightning: Client; router: Client }>;

export default Pay;

/**
 * Whether Lightning Box takes a payment itself while the wallet is offline.
 * Only for the user's alias: <pubkey>@domain is forwarding only.
 */
function takesCustody(user: IUserDB, requestedUsername: string) {
  return !config.disableCustodial && requestedUsername === user.alias;
}

type Metadata = [string, string][];

function constructLnUrlPayMetaData(username: string, domain: string): Metadata {
  return [
    ["text/plain", `${username}@${domain}:  Thank you for the sats!`],
    ["text/identifier", `${username}@${domain}`],
  ];
}

interface ILnUrlPayParams {
  amount: number;
  comment?: string;
  payerData?: string;
  paymentOption?: string;
  nostr?: string;
  // Optional NIP-57 Appendix B callback hint; not required by Blixt Wallet's Lightning Box protocol implementation.
  lnurl?: string;
}

function parseSendTextCallbackQueryParams(params: any): ILnUrlPayParams {
  const rawAmount = params?.amount;
  if (
    (typeof rawAmount !== "string" && typeof rawAmount !== "number") ||
    !/^\d+$/.test(String(rawAmount))
  ) {
    throw new InvalidLnurlPayRequestError("Invalid amount.");
  }

  const amount = Number(rawAmount);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new InvalidLnurlPayRequestError("Invalid amount.");
  }

  const comment = params.comment;
  if (comment !== undefined && typeof comment !== "string") {
    throw new InvalidLnurlPayRequestError("Invalid comment.");
  }

  const payerData = params.payerdata;
  if (payerData !== undefined && typeof payerData !== "string") {
    throw new InvalidLnurlPayRequestError("Invalid payer data.");
  }

  const paymentOption = params.paymentOption;
  if (paymentOption !== undefined && (typeof paymentOption !== "string" || !paymentOption)) {
    throw new InvalidLnurlPayRequestError("Unsupported paymentOption");
  }

  const nostr = params.nostr;
  if (
    nostr !== undefined &&
    (typeof nostr !== "string" ||
      nostr.length === 0 ||
      Buffer.byteLength(nostr, "utf8") > MAX_NOSTR_ZAP_REQUEST_BYTES)
  ) {
    throw new InvalidLnurlPayRequestError("Invalid nostr zap request.");
  }

  // Optional NIP-57 Appendix B query parameter; forwarded if present, but not required by Blixt Wallet's Lightning Box protocol implementation.
  const lnurl = params.lnurl;
  if (
    lnurl !== undefined &&
    (typeof lnurl !== "string" ||
      lnurl.length === 0 ||
      Buffer.byteLength(lnurl, "utf8") > MAX_LNURL_PARAM_BYTES)
  ) {
    throw new InvalidLnurlPayRequestError("Invalid lnurl.");
  }

  return { amount, comment, payerData, paymentOption, nostr, lnurl };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Handles a custom message from a peer. Any peer can send these, at any rate
 * and up to 65 KB each, so nothing is decoded or logged for a peer that has no
 * request waiting for an answer.
 */
function customMessageHandler(data: any) {
  try {
    const customMessage = lnrpc.CustomMessage.decode(data);
    if (customMessage.type !== LnurlPayRequestLNP2PType) {
      return;
    }
    const peerPubkey = bytesToHexString(customMessage.peer);
    if (!pendingRequestsPerPubkey.has(peerPubkey)) {
      return;
    }

    const answer = JSON.parse(utf8Decoder.decode(customMessage.data)) as unknown;
    if (!isRecord(answer) || !Number.isSafeInteger(answer.id)) {
      console.error(`Ignoring malformed LNURL-pay forwarding answer from ${peerPubkey}`);
      return;
    }
    const requestId = answer.id as number;

    const forwardingRequest = lnurlPayForwardingRequests.get(requestId);
    // Only the wallet the request was sent to may answer it.
    if (!forwardingRequest || forwardingRequest.pubkey !== peerPubkey) {
      console.error(`Ignoring answer to unknown LNURL-pay forwarding request ${requestId}`);
      return;
    }
    if (forwardingRequest.expectedResponse !== answer.request) {
      console.error(`Ignoring out-of-phase LNURL-pay forwarding answer ${requestId}`);
      return;
    }
    clearForwardingRequest(requestId);

    // The answer is passed on to the payer, so only a JSON object is accepted.
    if (!isRecord(answer.data)) {
      console.error(`LNURL-pay forwarding answer ${requestId} carries no object`);
      forwardingRequest.response.send(unavailable(forwardingRequest.alias));
      return;
    }

    if (forwardingRequest.expectedResponse === "LNURLPAY_REQUEST1_RESPONSE") {
      forwardingRequest.response.send({
        ...answer.data,
        callback: `${config.domainUrl}/lightning-address/${forwardingRequest.alias}/send`,
      });
    } else {
      forwardingRequest.response.send(answer.data);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Error when handling custom message: ${message}`);
  }
}

function unavailable(requestedUsername: string) {
  return {
    status: "ERROR",
    reason: `It's not possible to pay ${requestedUsername}@${config.domain} at this time.`,
  };
}

/**
 * Sends an LNURL-pay request to the wallet and leaves the reply open until the
 * wallet answers or the request times out.
 */
async function forwardToWallet(
  lightning: Client,
  user: IUserDB,
  requestedUsername: string,
  response: FastifyReply,
  requestType: ForwardRequestType,
  data: {
    amount: number;
    comment?: string;
    payerdata?: string;
    paymentOption?: string;
    nostr?: string;
    lnurl?: string;
  } | null,
) {
  const requestId = registerForwardingRequest(
    user,
    requestedUsername,
    response,
    `${requestType}_RESPONSE` as ForwardResponseType,
  );
  if (requestId === null) {
    response.code(429);
    return {
      status: "ERROR",
      reason: `Too many requests for ${requestedUsername}@${config.domain}. Try again in a moment.`,
    };
  }

  const request: ILnurlPayForwardP2PMessage = {
    id: requestId,
    request: requestType,
    data,
    metadata: {
      lightningAddress: `${requestedUsername}@${config.domain}`,
      supportsPaymentOptions: true,
    },
  };

  try {
    await sendCustomMessage(
      lightning,
      user.pubkey,
      LnurlPayRequestLNP2PType,
      JSON.stringify(request),
    );
  } catch (error) {
    // Typically the wallet disconnected after the peer list was read.
    console.error(`Could not forward LNURL-pay request ${requestId}`, error);
    if (clearForwardingRequest(requestId)) {
      return unavailable(requestedUsername);
    }
  }

  // The wallet's answer is sent later; returning the reply tells Fastify not
  // to send an empty response now.
  return response;
}

/**
 * Registers a request that waits for the wallet's answer. Returns null when
 * the recipient already has too many.
 */
function registerForwardingRequest(
  user: IUserDB,
  requestedUsername: string,
  response: FastifyReply,
  expectedResponse: ForwardResponseType,
  now = Date.now(),
): number | null {
  const pubkey = user.pubkey.toLowerCase();

  const pending = pendingRequestsPerPubkey.get(pubkey) ?? 0;
  if (pending >= MAX_PENDING_FORWARDS_PER_RECIPIENT) {
    return null;
  }
  let minute = forwardsPerPubkeyThisMinute.get(pubkey);
  if (!minute || now - minute.windowStart >= 60_000) {
    minute = { windowStart: now, count: 0 };
    forwardsPerPubkeyThisMinute.set(pubkey, minute);
  }
  if (minute.count >= MAX_FORWARDS_PER_RECIPIENT_PER_MINUTE) {
    return null;
  }
  minute.count += 1;
  pendingRequestsPerPubkey.set(pubkey, pending + 1);

  const requestId = lnurlPayForwardingRequestCounter++;
  const timeout = setTimeout(() => {
    if (clearForwardingRequest(requestId)) {
      response.send(unavailable(requestedUsername));
    }
  }, FORWARDING_TIMEOUT_MS);
  timeout.unref?.();

  lnurlPayForwardingRequests.set(requestId, {
    pubkey,
    response,
    alias: requestedUsername,
    expectedResponse,
    timeout,
  });
  return requestId;
}

/** Removes a waiting request. Returns false when it was already answered. */
function clearForwardingRequest(requestId: number) {
  const request = lnurlPayForwardingRequests.get(requestId);
  if (!request) {
    return false;
  }
  clearTimeout(request.timeout);
  lnurlPayForwardingRequests.delete(requestId);

  const pending = (pendingRequestsPerPubkey.get(request.pubkey) ?? 1) - 1;
  if (pending > 0) {
    pendingRequestsPerPubkey.set(request.pubkey, pending);
  } else {
    pendingRequestsPerPubkey.delete(request.pubkey);
  }
  return true;
}

class InvalidLnurlPayRequestError extends Error {}
