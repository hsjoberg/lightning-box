import { FastifyPluginAsync } from "fastify";
import { Client } from "@grpc/grpc-js";
import Long from "long";

import { bytesToHexString, generateBytes } from "../utils/common";
import {
  completeWithdrawal,
  getOpenWithdrawals,
  getPayment,
  getWithdrawablePayments,
  markPaymentSettled,
  releaseWithdrawal,
  reservePaymentsForWithdrawal,
  sumMsat,
} from "../db/payment";
import {
  decodePayReq,
  lookupPayment,
  PaymentOutcome,
  sendPaymentSync,
  subscribeInvoices,
} from "../utils/lnd-api";
import { MSAT } from "../utils/constants";
import getDb from "../db/db";
import { getWithdrawalCode } from "../db/withdrawalCode";
import { getState, setState } from "../db/state";
import config from "../../config/config";
import { lnrpc } from "../proto";
import { subscribeWithReconnect } from "../utils/reconnecting-stream";

// A challenge (k1) can be used once and for this long.
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const MAX_OPEN_CHALLENGES_PER_CODE = 20;
const MAX_PAYMENT_REQUEST_LENGTH = 4096;
// How long a request waits for lnd's answer about an earlier withdrawal.
const OUTCOME_LOOKUP_TIMEOUT_MS = 3_000;
const SETTLE_INDEX_STATE = "invoiceSettleIndex";

const Withdraw = async function (app, { lightning, router }) {
  const db = await getDb();
  const challenges = new Map<string, { code: string; expiresAt: number }>();
  let lastChallengeSweepMs = 0;
  // Withdrawals this process is paying right now. Their outcome comes from the
  // payment call itself; lnd is only asked about the others.
  const activeWithdrawals = new Set<string>();
  // Withdrawals whose outcome is being asked from lnd right now.
  const settling = new Map<string, Promise<PaymentOutcome>>();

  // The last settled invoice that was handled. Every new subscription starts
  // after it, so payments that settled while Lightning Box or lnd was down are
  // credited when the stream is back.
  let settleIndex = Long.fromString((await getState(db, SETTLE_INDEX_STATE)) ?? "0", true);

  async function handleInvoice(data: Uint8Array) {
    const invoice = lnrpc.Invoice.decode(data);
    if (!invoice.settled) {
      return;
    }
    // Check if this invoice relates to Lightning Box
    const payment = await getPayment(db, invoice.paymentRequest);
    if (payment && (await markPaymentSettled(db, payment.paymentRequest))) {
      console.log(`Payment for ${payment.userAlias} settled`);
    }
    if (invoice.settleIndex.greaterThan(settleIndex)) {
      settleIndex = Long.fromValue(invoice.settleIndex);
      await setState(db, SETTLE_INDEX_STATE, settleIndex.toString());
    }
  }

  // One invoice at a time, so the stored index never runs ahead of an invoice
  // that is still being handled.
  let invoiceQueue: Promise<void> = Promise.resolve();
  const stopInvoices = subscribeWithReconnect(
    () => subscribeInvoices(lightning, settleIndex),
    (data) => {
      invoiceQueue = invoiceQueue
        .then(() => handleInvoice(data))
        .catch((error) => console.error("Could not handle an invoice update", error));
      return invoiceQueue;
    },
    { name: "SubscribeInvoices" },
  );
  app.addHook("onClose", async () => stopInvoices());

  /**
   * Records lnd's outcome for a withdrawal whose payment call did not report
   * one (the call failed, timed out, or the process stopped during it).
   */
  function settleWithdrawal(paymentHash: string, timeoutMs: number) {
    // One lookup per hash at a time. A new withdrawal with the same hash is
    // refused while one runs, so an answer from before it can't free its
    // payments.
    const running = settling.get(paymentHash);
    if (running) {
      return running;
    }
    const run = (async () => {
      const outcome = await lookupPayment(router, paymentHash, timeoutMs);
      if (outcome === "SUCCEEDED") {
        await completeWithdrawal(db, paymentHash);
      } else if (outcome === "FAILED" || outcome === "NOT_FOUND") {
        await releaseWithdrawal(db, paymentHash);
      } else {
        // Still in flight, or lnd can't be asked. The payments stay set aside.
        console.warn(`Outcome of withdrawal ${paymentHash} is not known yet`);
      }
      return outcome;
    })().finally(() => settling.delete(paymentHash));
    settling.set(paymentHash, run);
    return run;
  }

  async function settleOpenWithdrawals(userAlias?: string, timeoutMs = OUTCOME_LOOKUP_TIMEOUT_MS) {
    for (const paymentHash of await getOpenWithdrawals(db, userAlias)) {
      if (!activeWithdrawals.has(paymentHash)) {
        await settleWithdrawal(paymentHash, timeoutMs);
      }
    }
  }

  async function payWithdrawal(paymentHash: string, paymentRequest: string, amountMsat: number) {
    try {
      const result = await sendPaymentSync(lightning, paymentRequest, feeLimitMsat(amountMsat));
      if (!result.paymentError && result.paymentPreimage?.length > 0) {
        await completeWithdrawal(db, paymentHash);
        return;
      }
      console.error(`Withdrawal ${paymentHash} was not paid: ${result.paymentError}`);
      // lnd decides whether the payments are freed: an error from this call
      // does not always mean that nothing is in flight.
      await settleWithdrawal(paymentHash, OUTCOME_LOOKUP_TIMEOUT_MS);
    } catch (error) {
      console.error(`Withdrawal ${paymentHash}: payment call failed`, error);
      await settleWithdrawal(paymentHash, OUTCOME_LOOKUP_TIMEOUT_MS).catch((lookupError) => {
        console.error(`Withdrawal ${paymentHash}: outcome lookup failed`, lookupError);
      });
    } finally {
      activeWithdrawals.delete(paymentHash);
    }
  }

  // Withdrawals that were open when the process last stopped.
  settleOpenWithdrawals(undefined, 10_000).catch((error) => {
    console.error("Could not check open withdrawals", error);
  });

  function createChallenge(code: string, k1: string, now = Date.now()) {
    if (now - lastChallengeSweepMs >= 1000 || now < lastChallengeSweepMs) {
      lastChallengeSweepMs = now;
      for (const [key, challenge] of challenges) {
        if (challenge.expiresAt <= now) {
          challenges.delete(key);
        }
      }
    }

    // The oldest challenges of this code give way; a Map keeps insertion order.
    const ofThisCode = [...challenges].filter(([, challenge]) => challenge.code === code);
    const tooMany = Math.max(0, ofThisCode.length - MAX_OPEN_CHALLENGES_PER_CODE + 1);
    for (const [key] of ofThisCode.slice(0, tooMany)) {
      challenges.delete(key);
    }
    challenges.set(k1, { code, expiresAt: now + CHALLENGE_TTL_MS });
  }

  app.get<{
    Params: { code: string };
    Querystring: { balanceCheck?: string; single?: string };
  }>("/withdraw/:code", async (request, response) => {
    const code = request.params.code;
    const { balanceCheck } = request.query;

    const withdrawalCode = await getWithdrawalCode(db, code);
    if (!withdrawalCode) {
      return {
        status: "ERROR",
        reason: "Invalid withdrawal code.",
      };
    }

    await settleOpenWithdrawals(withdrawalCode.userAlias);
    const payments = await getWithdrawablePayments(db, withdrawalCode.userAlias);
    const totalWithdrawalMsat = sumMsat(payments);
    if (totalWithdrawalMsat <= 0 && balanceCheck === undefined) {
      return {
        status: "ERROR",
        reason: "No funds available.",
      };
    }

    const k1 = bytesToHexString(await generateBytes(32));
    createChallenge(code, k1);

    const withdrawRequest: ILnUrlWithdrawRequest = {
      tag: "withdrawRequest",
      callback: `${config.domainUrl}/withdraw/${code}/callback`,
      defaultDescription: `Lightning Box:  Withdrawal for ${withdrawalCode.userAlias}@${config.domain}`,
      k1,
      minWithdrawable: totalWithdrawalMsat,
      maxWithdrawable: totalWithdrawalMsat,
      balanceCheck: `${config.domainUrl}/withdraw/${code}?balanceCheck`,
    };
    if (balanceCheck !== undefined) {
      withdrawRequest.currentBalance = totalWithdrawalMsat / MSAT;
    }

    return withdrawRequest;
  });

  app.get<{
    Params: { code: string };
    Querystring: Partial<ILnUrlWithdrawResponse>;
  }>("/withdraw/:code/callback", async (request, response) => {
    const code = request.params.code;
    const { k1, pr } = request.query;
    const error = (reason: string) => ({ status: "ERROR", reason });

    if (typeof pr !== "string" || pr.length === 0) {
      return error("Missing parameter pr.");
    }
    if (pr.length > MAX_PAYMENT_REQUEST_LENGTH) {
      return error("Invalid payment request.");
    }

    const challenge = typeof k1 === "string" ? challenges.get(k1) : undefined;
    if (!challenge || challenge.code !== code || challenge.expiresAt <= Date.now()) {
      return error("Invalid request.");
    }
    // Used once, whatever happens next.
    challenges.delete(k1 as string);

    const withdrawalCode = await getWithdrawalCode(db, code);
    if (!withdrawalCode) {
      return error("Invalid withdrawal code.");
    }
    const userAlias = withdrawalCode.userAlias;

    let paymentHash: string;
    let amountMsat: number;
    try {
      const paymentRequest = await decodePayReq(lightning, pr);
      paymentHash = paymentRequest.paymentHash.toLowerCase();
      amountMsat = paymentRequest.numMsat.toNumber();
    } catch {
      return error("Invalid payment request.");
    }
    if (!/^[0-9a-f]{64}$/.test(paymentHash)) {
      return error("Invalid payment request.");
    }

    if (activeWithdrawals.has(paymentHash) || settling.has(paymentHash)) {
      return error("A withdrawal is already in progress.");
    }
    // From here until the payment call returns, this process owns the hash, so
    // nothing else frees its payments because lnd doesn't know it yet.
    activeWithdrawals.add(paymentHash);
    let reserved = false;
    try {
      await settleOpenWithdrawals(userAlias);

      // lnd must not know a payment with this hash that succeeded or is in
      // flight: its outcome would later be read as this withdrawal's.
      const known = await lookupPayment(router, paymentHash, OUTCOME_LOOKUP_TIMEOUT_MS);
      if (known === "SUCCEEDED") {
        return error("This invoice is already paid.");
      } else if (known === "UNKNOWN") {
        return error("Unable to withdraw at this time. Try again later.");
      }

      const reservation = await reservePaymentsForWithdrawal(
        db,
        userAlias,
        paymentHash,
        pr,
        amountMsat,
      );
      if (reservation === "IN_PROGRESS") {
        return error("A withdrawal is already in progress.");
      } else if (reservation === "HASH_USED") {
        return error("This invoice was used for an earlier withdrawal.");
      } else if (reservation === "NO_FUNDS") {
        return error("No funds available.");
      } else if (reservation === "AMOUNT_MISMATCH") {
        return error("Amount mismatch");
      }
      reserved = true;
    } finally {
      if (!reserved) {
        activeWithdrawals.delete(paymentHash);
      }
    }

    // The payment is made after the answer, as LNURL-withdraw asks.
    payWithdrawal(paymentHash, pr, amountMsat).catch((payError) => {
      console.error(`Withdrawal ${paymentHash} failed unexpectedly`, payError);
    });
    return { status: "OK" };
  });
} as FastifyPluginAsync<{ lightning: Client; router: Client }>;

export default Withdraw;

/**
 * The highest routing fee paid for a withdrawal. 0 unless configured: the
 * withdrawer chooses the invoice and its route hints, so they can collect
 * whatever is allowed here.
 */
function feeLimitMsat(amountMsat: number) {
  const percent = config.withdrawalMaxFeePercent ?? 0;
  if (!Number.isFinite(percent) || percent <= 0) {
    return 0;
  }
  return Math.floor((amountMsat * Math.min(percent, 100)) / 100);
}

interface ILnUrlWithdrawRequest {
  tag: "withdrawRequest";
  callback: string;
  k1: string;
  defaultDescription: string;
  minWithdrawable: number;
  maxWithdrawable: number;
  balanceCheck: string;
  currentBalance?: number;
}

interface ILnUrlWithdrawResponse {
  k1: string;
  pr: string;
}
