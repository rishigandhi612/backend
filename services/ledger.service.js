/**
 * Ledger & Reporting Service
 *
 * Reports:
 *   1. Customer Ledger          — full Dr/Cr history for one customer
 *   2. Outstanding Bills        — unpaid/partial bills across all customers
 *   3. Bill-wise Receivables    — per customer summary (billed, collected, pending)
 *   4. Ageing Analysis          — 0-30, 31-60, 61-90, 90+ days
 *   5. Bank-wise Collection     — receipts grouped by bank
 *
 * Date filtering:
 *   - financialYear: "2024-25" | "current" | "previous"
 *   - startDate / endDate: ISO date strings (takes priority over financialYear)
 *   - If neither provided, defaults to current financial year
 */

const prisma = require("../config/prisma");
const {
  enrichBillsWithPostedNotes,
  getPostedNoteTotalsBeforeDate,
  getPostedNotesForCustomer,
} = require("./invoiceNote.service");
const { getCustomerOnAccountBalance } = require("./voucher.service");

// ── Helpers ────────────────────────────────────────────────────────────────────

const toFloat = (val) => parseFloat(parseFloat(val ?? 0).toFixed(2));

const getBalanceType = (balance) => {
  if (balance > 0) return "RECEIVABLE";
  if (balance < 0) return "PAYABLE";
  return "SETTLED";
};

const computeBillStatus = (billAmount, allocatedAmount) => {
  const bill = toFloat(billAmount);
  const allocated = toFloat(allocatedAmount);
  if (allocated === 0) return "UNPAID";
  if (allocated < bill) return "PARTIAL";
  if (allocated === bill) return "PAID";
  if (allocated > bill) return "OVERPAID";
  return "UNPAID";
};

const hydrateBill = (bill) => ({
  ...bill,
  billAmount: toFloat(bill.billAmount),
  allocatedAmount: toFloat(bill.allocatedAmount),
  pendingAmount: toFloat(bill.billAmount) - toFloat(bill.allocatedAmount),
  status: computeBillStatus(bill.billAmount, bill.allocatedAmount),
});

/**
 * Resolve date range from filter options.
 * Priority: explicit startDate/endDate > financialYear > current FY default
 */
const resolveDateRange = (opts = {}) => {
  const { startDate, endDate, financialYear } = opts;

  if (startDate || endDate) {
    return {
      startDate: startDate ? new Date(startDate) : new Date("2000-01-01"),
      endDate: endDate ? new Date(endDate) : new Date(),
    };
  }

  const now = new Date();
  const currentMonth = now.getMonth();
  const currentYear = now.getFullYear();

  let startYear;
  if (
    financialYear &&
    financialYear !== "current" &&
    financialYear !== "previous"
  ) {
    // Format "2024-25"
    startYear = parseInt(financialYear.split("-")[0]);
  } else if (financialYear === "previous") {
    startYear = currentMonth < 3 ? currentYear - 2 : currentYear - 1;
  } else {
    // current (default)
    startYear = currentMonth < 3 ? currentYear - 1 : currentYear;
  }

  return {
    startDate: new Date(startYear, 3, 1), // April 1
    endDate: new Date(startYear + 1, 2, 31, 23, 59, 59, 999), // March 31
  };
};

/**
 * Days between two dates (positive = overdue)
 */
const daysDiff = (from, to = new Date()) => {
  return Math.floor((to - new Date(from)) / (1000 * 60 * 60 * 24));
};

const getCustomerOpeningContext = async (customerId, startDate, endDate) => {
  const [
    previousBills,
    previousReceipts,
    previousPayments,
    previousNotes,
    currentOpeningBills,
  ] = await Promise.all([
    prisma.bill.aggregate({
      where: {
        customerId,
        invoiceDate: { lt: startDate },
      },
      _sum: { billAmount: true },
      _count: { id: true },
    }),
    prisma.voucher.aggregate({
      where: {
        customerId,
        type: "RECEIPT",
        voucherDate: { lt: startDate },
      },
      _sum: { totalAmount: true },
      _count: { id: true },
    }),
    prisma.voucher.aggregate({
      where: {
        customerId,
        type: "PAYMENT",
        voucherDate: { lt: startDate },
      },
      _sum: { totalAmount: true },
      _count: { id: true },
    }),
    getPostedNoteTotalsBeforeDate(customerId, startDate),
    prisma.bill.findMany({
      where: {
        customerId,
        isOpeningBalance: true,
        invoiceDate: { gte: startDate, lte: endDate },
      },
      orderBy: { invoiceDate: "asc" },
    }),
  ]);

  const previousBillsTotal = toFloat(previousBills._sum.billAmount ?? 0);
  const previousReceiptsTotal = toFloat(previousReceipts._sum.totalAmount ?? 0);
  const previousPaymentsTotal = toFloat(previousPayments._sum.totalAmount ?? 0);
  const previousDebitNotesTotal = toFloat(previousNotes.increaseTotal ?? 0);
  const previousCreditNotesTotal = toFloat(previousNotes.decreaseTotal ?? 0);
  const previousActivityCount =
    previousBills._count.id +
    previousReceipts._count.id +
    previousPayments._count.id +
    (previousNotes.count ?? 0);
  const broughtForwardBalance = toFloat(
    previousBillsTotal +
      previousPaymentsTotal +
      previousDebitNotesTotal -
      previousReceiptsTotal -
      previousCreditNotesTotal,
  );
  const storedOpeningBalance = toFloat(
    currentOpeningBills.reduce(
      (sum, bill) => sum + toFloat(bill.billAmount),
      0,
    ),
  );
  const hasPreviousActivity = previousActivityCount > 0;

  return {
    hasPreviousActivity,
    broughtForwardBalance,
    storedOpeningBalance,
    currentOpeningBills,
    openingBalance: hasPreviousActivity
      ? broughtForwardBalance
      : storedOpeningBalance,
    openingSource: hasPreviousActivity
      ? "PREVIOUS_CLOSING_BALANCE"
      : currentOpeningBills.length > 0
        ? "OPENING_BALANCE_TABLE"
        : "NONE",
  };
};

// ── 1. Customer Ledger ─────────────────────────────────────────────────────────

/**
 * Full transaction history for one customer.
 * Combines Bills (debits) and Vouchers (credits) into a single
 * chronological ledger with running balance.
 *
 * @param {string} customerId  - MongoDB Customer._id
 * @param {Object} opts
 * @param {string} [opts.startDate]
 * @param {string} [opts.endDate]
 * @param {string} [opts.financialYear]
 * @param {number} [opts.page]
 * @param {number} [opts.limit]
 * @param {string} [opts.sortOrder]  "asc" | "desc" (default: asc)
 */
// ─────────────────────────────────────────────────────────────────────────────
// getCustomerLedger — corrected version
//
// Assumes these already exist in your codebase (unchanged):
//   prisma, resolveDateRange, getCustomerOpeningContext,
//   getPostedNotesForCustomer, hydrateBill, toFloat, getBalanceType
//
// Adjust the two "ACTIVE_*" filters below to match your schema.
// ─────────────────────────────────────────────────────────────────────────────

const BUSINESS_TZ_OFFSET_MIN = 330; // IST (UTC+5:30). Used only for same-day ordering.

// Exclude cancelled/void/deleted rows. Rename fields to match your schema,
// and make sure getCustomerOpeningContext applies the SAME filters.
const ACTIVE_BILL_FILTER = { /*status: { not: "CANCELLED" } , deletedAt: null */ };
const ACTIVE_VOUCHER_FILTER = { /* status: { not: "CANCELLED" } , deletedAt: null */ };

const TYPE_ORDER = {
  OPENING_BALANCE: 1,
  INVOICE: 2,
  DEBIT_NOTE: 3,
  CREDIT_NOTE: 3,
  RECEIPT: 4,
  PAYMENT: 4,
};

// ── Money helpers: do all math in integer paise to avoid float drift ─────────
const toPaise = (v) => {
  if (v === null || v === undefined) return 0;
  const n = Number(v.toString());
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
};
const fromPaise = (p) => p / 100;

// Calendar day in business timezone, e.g. "2026-03-31"
const dayKey = (d) =>
  new Date(new Date(d).getTime() + BUSINESS_TZ_OFFSET_MIN * 60000)
    .toISOString()
    .slice(0, 10);

const getCustomerLedger = async (customerId, opts = {}) => {
  // ── Sanitize pagination (query params often arrive as strings) ─────────────
  const page = Math.max(1, parseInt(opts.page, 10) || 1);
  const limit = Math.min(500, Math.max(1, parseInt(opts.limit, 10) || 50));
  const sortOrder = opts.sortOrder === "desc" ? "desc" : "asc";
  const debug = opts.debug === true || opts.debug === "true";

  const { startDate, endDate } = resolveDateRange(opts);
  // NOTE: resolveDateRange should return endDate as end-of-day in the business
  // timezone (e.g. 23:59:59.999 IST), otherwise records on endDate are dropped.

  const openingContext = await getCustomerOpeningContext(
    customerId,
    startDate,
    endDate,
  );
  const openingPaise = toPaise(openingContext.openingBalance);

  // ── Fetch ──────────────────────────────────────────────────────────────────
  const [bills, vouchers, notes] = await Promise.all([
    prisma.bill.findMany({
      where: {
        customerId,
        ...ACTIVE_BILL_FILTER,
        ...(openingContext.hasPreviousActivity
          ? { isOpeningBalance: false }
          : {}),
        invoiceDate: { gte: startDate, lte: endDate },
      },
    }),
    prisma.voucher.findMany({
      where: {
        customerId,
        ...ACTIVE_VOUCHER_FILTER,
        type: { in: ["RECEIPT", "PAYMENT"] },
        voucherDate: { gte: startDate, lte: endDate },
      },
      include: {
        allocations: {
          include: { bill: { select: { invoiceNumber: true } } },
        },
      },
    }),
    getPostedNotesForCustomer(customerId, { startDate, endDate }),
  ]);

  // ── Build entries (debit/credit stored in integer paise internally) ────────
  const entries = [];

  const makeEntry = (e) => ({
    voucherId: null,
    mongoInvoiceId: null,
    ...e,
    balance: 0,
  });

  // Brought-forward row
  const hasBF = openingContext.hasPreviousActivity && openingPaise !== 0;
  if (hasBF) {
    entries.push(
      makeEntry({
        date: startDate,
        type: "OPENING_BALANCE",
        referenceNumber: "B/F",
        referenceId: null,
        description: "Opening Balance — Brought Forward",
        debitP: openingPaise > 0 ? openingPaise : 0,
        creditP: openingPaise < 0 ? Math.abs(openingPaise) : 0,
        isBroughtForward: true,
        details: {
          source: openingContext.openingSource,
          openingBalance: fromPaise(openingPaise),
        },
      }),
    );
  } else if (!openingContext.hasPreviousActivity && openingPaise !== 0) {
    // Opening balance exists but no B/F row and no previous activity:
    // the summary would be inconsistent. Surface it instead of hiding it.
    console.warn(
      `[ledger] customer ${customerId}: openingBalance=${openingContext.openingBalance} ` +
        `but hasPreviousActivity=false; treating opening as 0 in running balance.`,
    );
  }

  // Bills → DEBIT
  for (const bill of bills) {
    const h = hydrateBill(bill);
    const amountP = toPaise(h.billAmount);
    entries.push(
      makeEntry({
        date: bill.invoiceDate,
        type: bill.isOpeningBalance ? "OPENING_BALANCE" : "INVOICE",
        referenceNumber: bill.invoiceNumber,
        referenceId: bill.id,
        mongoInvoiceId: bill.mongoInvoiceId ?? null,
        description: bill.isOpeningBalance
          ? `Opening Balance — ${bill.invoiceNumber}`
          : `Invoice ${bill.invoiceNumber}`,
        debitP: amountP,
        creditP: 0,
        details: {
          billAmount: fromPaise(amountP),
          allocatedAmount: h.allocatedAmount,
          pendingAmount: h.pendingAmount,
          status: h.status,
          isOpeningBalance: Boolean(bill.isOpeningBalance),
        },
      }),
    );
  }

  // Vouchers → CREDIT (RECEIPT) / DEBIT (PAYMENT)
  for (const voucher of vouchers) {
    const amountP = toPaise(voucher.totalAmount);
    const isReceipt = voucher.type === "RECEIPT";

    entries.push(
      makeEntry({
        date: voucher.voucherDate,
        type: voucher.type,
        referenceNumber: voucher.voucherId,
        referenceId: voucher.id,
        voucherId: voucher.voucherId ?? null,
        description:
          `${isReceipt ? "Receipt" : "Payment"} ${voucher.voucherId}` +
          (voucher.narration ? ` — ${voucher.narration}` : ""),
        debitP: isReceipt ? 0 : amountP,
        creditP: isReceipt ? amountP : 0,
        details: {
          paymentMethod: voucher.paymentMethod,
          bankId: voucher.bankId,
          bankName: voucher.bankName,
          utrNumber: voucher.utrNumber,
          chequeNumber: voucher.chequeNumber,
          onAccountAmount: toFloat(voucher.onAccountAmount),
          allocations: voucher.allocations.map((a) => ({
            billId: a.billId,
            invoiceNumber: a.bill?.invoiceNumber ?? "On-Account",
            allocatedAmount: toFloat(a.allocatedAmount),
          })),
        },
      }),
    );
  }

  // Debit / Credit notes
  for (const note of notes) {
    const amountP = toPaise(note.amount);
    const increasesBalance = note.balanceEffect === "INCREASE";

    entries.push(
      makeEntry({
        date: note.noteDate,
        type: note.noteType,
        referenceNumber: note.noteNumber,
        referenceId: note.id,
        description:
          `${note.noteType === "DEBIT_NOTE" ? "Debit Note" : "Credit Note"} ${note.noteNumber}` +
          (note.invoiceNumber ? ` against ${note.invoiceNumber}` : "") +
          (note.reason ? ` — ${note.reason}` : ""),
        debitP: increasesBalance ? amountP : 0,
        creditP: increasesBalance ? 0 : amountP,
        details: {
          invoiceNumber: note.invoiceNumber,
          amount: fromPaise(amountP),
          noteType: note.noteType,
          balanceEffect: note.balanceEffect,
          narration: note.narration,
        },
      }),
    );
  }

  // ── Sort: calendar day → type order → timestamp → reference (deterministic) ─
  entries.sort((a, b) => {
    // B/F row always first
    if (a.isBroughtForward !== b.isBroughtForward) return a.isBroughtForward ? -1 : 1;

    const dk = dayKey(a.date).localeCompare(dayKey(b.date));
    if (dk !== 0) return dk;

    const t = (TYPE_ORDER[a.type] ?? 4) - (TYPE_ORDER[b.type] ?? 4);
    if (t !== 0) return t;

    const ts = new Date(a.date) - new Date(b.date);
    if (ts !== 0) return ts;

    return String(a.referenceNumber ?? "").localeCompare(String(b.referenceNumber ?? ""));
  });

  // ── Running balance (integer paise) ────────────────────────────────────────
  let runningP = 0;
  let periodDebitP = 0; // excludes the B/F row
  let periodCreditP = 0;

  for (const e of entries) {
    runningP += e.debitP - e.creditP;
    e.balance = fromPaise(runningP);

    if (!e.isBroughtForward) {
      periodDebitP += e.debitP;
      periodCreditP += e.creditP;
    }
  }

  const closingP = runningP; // single source of truth: last running balance
  const bfP = hasBF ? openingPaise : 0;

  // Sanity check: opening + period debit − period credit must equal closing
  if (bfP + periodDebitP - periodCreditP !== closingP) {
    console.error(
      `[ledger] customer ${customerId}: totals mismatch`,
      { bfP, periodDebitP, periodCreditP, closingP },
    );
  }

  // ── Summary (full dataset, before pagination) ──────────────────────────────
  const summary = {
    openingBalance: fromPaise(bfP),
    openingBalanceType: getBalanceType(fromPaise(bfP)),
    openingBalanceSource: openingContext.openingSource,
    // Period totals EXCLUDE the B/F row, so: opening + totalDebit − totalCredit = closing
    totalDebit: fromPaise(periodDebitP),
    totalCredit: fromPaise(periodCreditP),
    closingBalance: fromPaise(closingP),
    balanceType: getBalanceType(fromPaise(closingP)),
    totalEntries: entries.length,
    dateRange: { startDate, endDate },
  };

  // ── Optional debug breakdown: pass { debug: true } ─────────────────────────
  let debugInfo;
  // console.log("Debug mode enabled for getCustomerLedger", debug);
  if (debug) {
    const byType = {};
    const seen = new Set();
    const duplicates = [];
    for (const e of entries) {
      const b = (byType[e.type] ??= { count: 0, debit: 0, credit: 0 });
      b.count++;
      b.debit += e.debitP;
      b.credit += e.creditP;

      const k = `${e.type}:${e.referenceId}`;
      if (e.referenceId && seen.has(k)) duplicates.push(k);
      seen.add(k);
    }
    for (const b of Object.values(byType)) {
      b.debit = fromPaise(b.debit);
      b.credit = fromPaise(b.credit);
    }
    debugInfo = {
      byType,
      duplicates,
      openingContext,
      counts: { bills: bills.length, vouchers: vouchers.length, notes: notes.length },
    };
  }

  // ── Output shape: expose debit/credit in rupees, hide internal fields ──────
  let output = entries.map(({ debitP, creditP, isBroughtForward, ...rest }) => ({
    ...rest,
    debit: fromPaise(debitP),
    credit: fromPaise(creditP),
  }));

  if (sortOrder === "desc") output.reverse();

  // ── Paginate ───────────────────────────────────────────────────────────────
  const skip = (page - 1) * limit;
  const paginatedEntries = output.slice(skip, skip + limit);

  return {
    summary,
    ledger: paginatedEntries,
    pagination: {
      page,
      limit,
      total: output.length,
      totalPages: Math.ceil(output.length / limit),
    },
    ...(debug ? { debug: debugInfo } : {}),
  };
};


// ── 2. Outstanding Bills Report ────────────────────────────────────────────────

/**
 * All unpaid/partial bills across all customers (or one customer).
 * Sorted by invoiceDate ascending (oldest first).
 *
 * @param {Object} opts
 * @param {string} [opts.customerId]    Filter to one customer
 * @param {string} [opts.startDate]
 * @param {string} [opts.endDate]
 * @param {string} [opts.financialYear]
 * @param {number} [opts.page]
 * @param {number} [opts.limit]
 */
const getOutstandingBillsReport = async (opts = {}) => {
  const { customerId, page = 1, limit = 10 } = opts;
  const { startDate, endDate } = resolveDateRange(opts);
  const hasExplicitScope = Boolean(
    opts.financialYear || opts.startDate || opts.endDate,
  );
  const onAccountQuery = hasExplicitScope ? { startDate, endDate } : {};

  const where = {
    invoiceDate: { gte: startDate, lte: endDate },
  };
  if (customerId) where.customerId = customerId;

  const bills = await prisma.bill.findMany({
    where,
    orderBy: { invoiceDate: "asc" },
  });

  // Filter to only outstanding (not fully paid) after hydration
  const outstanding = (
    await enrichBillsWithPostedNotes(bills, { asOfDate: endDate })
  ).filter((b) => b.status !== "PAID");

  const balanceCustomerIds = customerId
    ? [customerId]
    : [...new Set(outstanding.map((b) => b.customerId).filter(Boolean))];
  const onAccountEntries = await Promise.all(
    balanceCustomerIds.map(async (id) => [
      id,
      await getCustomerOnAccountBalance(id, onAccountQuery),
    ]),
  );
  const onAccountByCustomerId = Object.fromEntries(onAccountEntries);
  const totalOnAccount = toFloat(
    onAccountEntries.reduce((s, [, balance]) => s + balance, 0),
  );

  // ── Totals ─────────────────────────────────────────────────────────────────

  const totalOriginalBillAmount = toFloat(
    outstanding.reduce((s, b) => s + b.billAmount, 0),
  );
  const totalBillAmount = toFloat(
    outstanding.reduce((s, b) => s + b.adjustedAmount, 0),
  );
  const totalAllocated = toFloat(
    outstanding.reduce((s, b) => s + b.allocatedAmount, 0),
  );
  const totalPending = toFloat(
    outstanding.reduce((s, b) => s + b.pendingAmount, 0),
  );
  const netPending = toFloat(Math.max(0, totalPending - totalOnAccount));

  const byStatus = {
    UNPAID: outstanding.filter((b) => b.status === "UNPAID").length,
    PARTIAL: outstanding.filter((b) => b.status === "PARTIAL").length,
    OVERPAID: outstanding.filter((b) => b.status === "OVERPAID").length,
  };

  // ── Paginate ───────────────────────────────────────────────────────────────

  const skip = (page - 1) * limit;
  const paged = outstanding.slice(skip, skip + limit).map((bill) => ({
    ...bill,
    onAccountBalance: toFloat(onAccountByCustomerId[bill.customerId] ?? 0),
  }));

  return {
    summary: {
      totalBills: outstanding.length,
      totalOriginalBillAmount,
      totalBillAmount,
      totalAllocated,
      totalPending,
      grossPending: totalPending,
      onAccount: totalOnAccount,
      totalOnAccount,
      netPending,
      byStatus,
      dateRange: { startDate, endDate },
    },
    onAccountBalances: onAccountByCustomerId,
    data: paged,
    pagination: {
      page,
      limit,
      total: outstanding.length,
      totalPages: Math.ceil(outstanding.length / limit),
    },
  };
};

// ── 3. Bill-wise Receivables Summary ──────────────────────────────────────────

/**
 * Per-customer summary: total billed, collected, pending.
 * One row per customer. All customers unless customerId is provided.
 *
 * @param {Object} opts
 * @param {string} [opts.customerId]
 * @param {string} [opts.startDate]
 * @param {string} [opts.endDate]
 * @param {string} [opts.financialYear]
 */
const getReceivablesSummary = async (opts = {}) => {
  const { customerId } = opts;
  const { startDate, endDate } = resolveDateRange(opts);

  const where = {
    invoiceDate: { gte: startDate, lte: endDate },
  };
  if (customerId) where.customerId = customerId;

  // Group by customerId using Prisma groupBy
  const bills = await prisma.bill.findMany({ where });
  const enrichedBills = await enrichBillsWithPostedNotes(bills, {
    asOfDate: endDate,
  });
  const customerMap = new Map();

  for (const bill of enrichedBills) {
    if (!customerMap.has(bill.customerId)) {
      customerMap.set(bill.customerId, {
        customerId: bill.customerId,
        totalBills: 0,
        totalBilled: 0,
        totalCollected: 0,
        totalPending: 0,
      });
    }

    const row = customerMap.get(bill.customerId);
    row.totalBills += 1;
    row.totalBilled = toFloat(row.totalBilled + bill.adjustedAmount);
    row.totalCollected = toFloat(row.totalCollected + bill.allocatedAmount);
    row.totalPending = toFloat(row.totalPending + bill.pendingAmount);
  }

  const rows = Array.from(customerMap.values()).map((row) => ({
    ...row,
    collectionRate:
      row.totalBilled > 0
        ? Math.round((row.totalCollected / row.totalBilled) * 100 * 100) / 100
        : 0,
  }));

  // Sort by totalPending descending (highest outstanding first)
  rows.sort((a, b) => b.totalPending - a.totalPending);

  // Grand totals
  const grandTotals = {
    totalBilled: toFloat(rows.reduce((s, r) => s + r.totalBilled, 0)),
    totalCollected: toFloat(rows.reduce((s, r) => s + r.totalCollected, 0)),
    totalPending: toFloat(rows.reduce((s, r) => s + r.totalPending, 0)),
    totalCustomers: rows.length,
    totalBills: rows.reduce((s, r) => s + r.totalBills, 0),
  };

  return {
    grandTotals,
    data: rows,
    dateRange: { startDate, endDate },
  };
};

// ── 4. Ageing Analysis ─────────────────────────────────────────────────────────

/**
 * Outstanding bills bucketed by age (days since invoiceDate).
 * Buckets: 0-30, 31-60, 61-90, 90+
 * Only includes bills with pendingAmount > 0.
 *
 * @param {Object} opts
 * @param {string} [opts.customerId]   Scope to one customer or all
 * @param {Date}   [opts.asOfDate]     Age calculated relative to this date (default: today)
 */
const getAgeingAnalysis = async (opts = {}) => {
  const { customerId, asOfDate = new Date() } = opts;

  const where = {};
  if (customerId) where.customerId = customerId;

  const bills = await prisma.bill.findMany({ where });
  const enrichedBills = await enrichBillsWithPostedNotes(bills, {
    asOfDate,
  });

  // Only outstanding bills
  const outstanding = enrichedBills.filter((b) => b.pendingAmount > 0);

  const buckets = {
    "0-30": { bills: [], totalPending: 0 },
    "31-60": { bills: [], totalPending: 0 },
    "61-90": { bills: [], totalPending: 0 },
    "90+": { bills: [], totalPending: 0 },
  };

  for (const bill of outstanding) {
    const age = daysDiff(bill.invoiceDate, asOfDate);
    const entry = {
      id: bill.id,
      invoiceNumber: bill.invoiceNumber,
      customerId: bill.customerId,
      invoiceDate: bill.invoiceDate,
      billAmount: bill.adjustedAmount,
      allocatedAmount: bill.allocatedAmount,
      pendingAmount: bill.pendingAmount,
      status: bill.status,
      ageDays: age,
      isOpeningBalance: bill.isOpeningBalance,
      debitNoteAmount: bill.debitNoteAmount,
      creditNoteAmount: bill.creditNoteAmount,
    };

    if (age <= 30) buckets["0-30"].bills.push(entry);
    else if (age <= 60) buckets["31-60"].bills.push(entry);
    else if (age <= 90) buckets["61-90"].bills.push(entry);
    else buckets["90+"].bills.push(entry);
  }

  // Compute bucket totals
  for (const key of Object.keys(buckets)) {
    buckets[key].count = buckets[key].bills.length;
    buckets[key].totalPending = toFloat(
      buckets[key].bills.reduce((s, b) => s + b.pendingAmount, 0),
    );
  }

  const totalPending = toFloat(
    outstanding.reduce((s, b) => s + b.pendingAmount, 0),
  );

  return {
    asOfDate,
    totalOutstandingBills: outstanding.length,
    totalPending,
    buckets,
  };
};

// ── 5. Bank-wise Collection Report ────────────────────────────────────────────

/**
 * Receipts grouped by bank (bankId + bankName).
 * Shows how much was collected through each bank in the period.
 *
 * @param {Object} opts
 * @param {string} [opts.startDate]
 * @param {string} [opts.endDate]
 * @param {string} [opts.financialYear]
 * @param {string} [opts.customerId]   Optional: filter to one customer
 */
const getBankwiseCollectionReport = async (opts = {}) => {
  const { customerId } = opts;
  const { startDate, endDate } = resolveDateRange(opts);

  const where = {
    type: "RECEIPT",
    voucherDate: { gte: startDate, lte: endDate },
  };
  if (customerId) where.customerId = customerId;

  const vouchers = await prisma.voucher.findMany({
    where,
    orderBy: { voucherDate: "asc" },
  });

  // Group by bankId (null = CASH)
  const bankMap = new Map();

  for (const v of vouchers) {
    const key = v.bankId ?? "CASH";
    const amount = toFloat(v.totalAmount);

    if (!bankMap.has(key)) {
      bankMap.set(key, {
        bankId: v.bankId ?? null,
        bankName: v.bankName ?? "Cash",
        paymentMethod: v.paymentMethod,
        totalReceipts: 0,
        totalAmount: 0,
        vouchers: [],
      });
    }

    const entry = bankMap.get(key);
    entry.totalReceipts += 1;
    entry.totalAmount = toFloat(entry.totalAmount + amount);
    entry.vouchers.push({
      voucherId: v.voucherId,
      voucherDate: v.voucherDate,
      customerId: v.customerId,
      amount,
      paymentMethod: v.paymentMethod,
      utrNumber: v.utrNumber,
      chequeNumber: v.chequeNumber,
      narration: v.narration,
    });
  }

  const banks = Array.from(bankMap.values()).sort(
    (a, b) => b.totalAmount - a.totalAmount,
  );

  const grandTotal = toFloat(banks.reduce((s, b) => s + b.totalAmount, 0));

  return {
    dateRange: { startDate, endDate },
    grandTotal,
    totalReceipts: vouchers.length,
    banks,
  };
};

module.exports = {
  getCustomerLedger,
  getOutstandingBillsReport,
  getReceivablesSummary,
  getAgeingAnalysis,
  getBankwiseCollectionReport,
  resolveDateRange,
  hydrateBill,
};
