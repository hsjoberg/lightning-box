import { Database } from "sqlite";

import { oneAtATime } from "./db";

export interface IAuthenticationDB {
  userAlias: string;
  pubeky: string;
}

export interface IPaymentDB {
  paymentRequest: string;
  paymentRequestForward: string | null;
  userAlias: string;
  amountSat: number;
  settled: number;
  forwarded: number;
  comment: string | null;
  // Payment hash of the withdrawal this payment is set aside for or paid by.
  reservedFor?: string | null;
  // Milliseconds. Missing on rows from before the column existed.
  createdAt?: number | null;
}

export async function createPayment(
  db: Database,
  {
    paymentRequest,
    paymentRequestForward,
    userAlias,
    amountSat,
    settled,
    forwarded,
    comment,
    createdAt,
  }: IPaymentDB,
) {
  await db.run(
    `INSERT INTO payment
      (
        paymentRequest,
        paymentRequestForward,
        userAlias,
        amountSat,
        settled,
        forwarded,
        comment,
        createdAt
      )
    VALUES
      (
        $paymentRequest,
        $paymentRequestForward,
        $userAlias,
        $amountSat,
        $settled,
        $forwarded,
        $comment,
        $createdAt
      )
    `,
    {
      $paymentRequest: paymentRequest,
      $paymentRequestForward: paymentRequestForward,
      $userAlias: userAlias,
      $amountSat: amountSat,
      $settled: settled,
      $forwarded: forwarded,
      $comment: comment,
      $createdAt: createdAt ?? Date.now(),
    },
  );
}

/**
 * Marks an invoice as paid. Nothing else changes: a settle event that is
 * delivered again must not make a forwarded payment withdrawable again.
 */
export async function markPaymentSettled(db: Database, paymentRequest: string) {
  const result = await db.run(
    `UPDATE payment SET settled = 1 WHERE paymentRequest = $paymentRequest AND settled = 0`,
    { $paymentRequest: paymentRequest },
  );
  return result.changes === 1;
}

/** How many unpaid invoices a user has that were created since `sinceMs`. */
export async function countUnsettledPaymentsSince(
  db: Database,
  userAlias: string,
  sinceMs: number,
) {
  const row = await db.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM payment
    WHERE userAlias = $userAlias AND settled = 0 AND createdAt >= $sinceMs`,
    { $userAlias: userAlias, $sinceMs: sinceMs },
  );
  return row?.count ?? 0;
}

export function getPayment(db: Database, paymentRequest: string) {
  return db.get<IPaymentDB>(`SELECT * FROM payment WHERE paymentRequest = $paymentRequest`, {
    $paymentRequest: paymentRequest,
  });
}

/** Paid invoices that are neither withdrawn nor set aside for a withdrawal. */
export function getWithdrawablePayments(db: Database, userAlias: string) {
  return db.all<IPaymentDB[]>(
    `SELECT * FROM payment
    WHERE userAlias = $userAlias AND settled = 1 AND forwarded = 0 AND reservedFor IS NULL`,
    {
      $userAlias: userAlias,
    },
  );
}

/** The amount stored in sat, in whole millisatoshi. */
export function sumMsat(payments: Pick<IPaymentDB, "amountSat">[]) {
  return payments.reduce((total, payment) => total + Math.round(payment.amountSat * 1000), 0);
}

export type ReservationResult =
  "RESERVED" | "IN_PROGRESS" | "HASH_USED" | "NO_FUNDS" | "AMOUNT_MISMATCH";

/**
 * Sets a user's withdrawable payments aside for one withdrawal, before it is
 * paid. Exactly these rows are marked forwarded when it succeeds, or freed
 * when it failed. Only one withdrawal per user can be open, and a payment hash
 * is used for one withdrawal only, so lnd's outcome for the hash always
 * belongs to these rows.
 */
export function reservePaymentsForWithdrawal(
  db: Database,
  userAlias: string,
  paymentHash: string,
  paymentRequestForward: string,
  expectedMsat: number,
): Promise<ReservationResult> {
  return oneAtATime(async () => {
    const open = await db.get(
      `SELECT 1 FROM payment
      WHERE userAlias = $userAlias AND forwarded = 0 AND reservedFor IS NOT NULL LIMIT 1`,
      { $userAlias: userAlias },
    );
    if (open) {
      return "IN_PROGRESS";
    }

    const used = await db.get(`SELECT 1 FROM payment WHERE reservedFor = $paymentHash LIMIT 1`, {
      $paymentHash: paymentHash,
    });
    if (used) {
      return "HASH_USED";
    }

    const reserved = await db.run(
      `UPDATE payment
      SET reservedFor = $paymentHash, paymentRequestForward = $paymentRequestForward
      WHERE userAlias = $userAlias AND settled = 1 AND forwarded = 0 AND reservedFor IS NULL`,
      {
        $paymentHash: paymentHash,
        $paymentRequestForward: paymentRequestForward,
        $userAlias: userAlias,
      },
    );
    if (!reserved.changes) {
      return "NO_FUNDS";
    }

    const rows = await db.all<Pick<IPaymentDB, "amountSat">[]>(
      `SELECT amountSat FROM payment WHERE reservedFor = $paymentHash`,
      { $paymentHash: paymentHash },
    );
    if (sumMsat(rows) !== expectedMsat) {
      await releaseWithdrawal(db, paymentHash);
      return "AMOUNT_MISMATCH";
    }
    return "RESERVED";
  });
}

/** The withdrawal was paid: its payments are forwarded for good. */
export async function completeWithdrawal(db: Database, paymentHash: string) {
  await db.run(
    `UPDATE payment SET forwarded = 1 WHERE reservedFor = $paymentHash AND forwarded = 0`,
    { $paymentHash: paymentHash },
  );
}

/** The withdrawal was not paid: its payments can be withdrawn again. */
export async function releaseWithdrawal(db: Database, paymentHash: string) {
  await db.run(
    `UPDATE payment SET reservedFor = NULL, paymentRequestForward = NULL
    WHERE reservedFor = $paymentHash AND forwarded = 0`,
    { $paymentHash: paymentHash },
  );
}

/** Payment hashes of withdrawals whose outcome is not recorded yet. */
export async function getOpenWithdrawals(db: Database, userAlias?: string) {
  const rows = await db.all<{ reservedFor: string }[]>(
    `SELECT DISTINCT reservedFor FROM payment
    WHERE forwarded = 0 AND reservedFor IS NOT NULL
      AND ($userAlias IS NULL OR userAlias = $userAlias)`,
    { $userAlias: userAlias ?? null },
  );
  return rows.map((row) => row.reservedFor);
}
