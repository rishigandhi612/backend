// Adjust this path to wherever your shared PrismaClient instance lives

const prisma = require("../config/prisma");
const Prisma = require("@prisma/client").Prisma;

// ---------- errors ----------
class ServiceError extends Error {
  constructor(status, message, errors) {
    super(message);
    this.status = status;
    this.errors = errors;
  }
}

// ---------- helpers ----------
const D = (v) => new Prisma.Decimal(v ?? 0);
const isNum = (v) =>
  v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
const str = (v) =>
  v === undefined || v === null ? v : String(v).trim() || null;
const WEIGHT_TOLERANCE = 0.01; // kg

// Indian FY: Apr -> Mar, e.g. 2026-27. Change the format if your other tables differ.
function getFinancialYear(date) {
  const d = new Date(date);
  const startYear = d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
  return `${startYear}-${String(startYear + 1).slice(-2)}`;
}

function derivePaymentStatus(paid, grand) {
  if (paid.lte(0)) return "UNPAID";
  if (paid.lt(grand)) return "PARTIAL";
  if (paid.eq(grand)) return "PAID";
  return "OVERPAID";
}

function computeGrandTotal({
  subTotal,
  otherCharges,
  discount,
  cgst,
  sgst,
  igst,
  roundOff,
}) {
  return subTotal
    .add(otherCharges)
    .sub(discount)
    .add(cgst)
    .add(sgst)
    .add(igst)
    .add(roundOff)
    .toDecimalPlaces(2);
}

// Validates a rolls array; pushes messages into `errors`
function validateRolls(rolls, label, errors) {
  if (!Array.isArray(rolls)) {
    errors.push(`${label}.rolls must be an array`);
    return;
  }
  rolls.forEach((r, i) => {
    const l = `${label}.rolls[${i}]`;
    if (!str(r.rollId)) errors.push(`${l}.rollId is required`);
    if (!isNum(r.netWeight) || Number(r.netWeight) <= 0)
      errors.push(`${l}.netWeight must be greater than 0`);
    if (
      r.grossWeight !== undefined &&
      r.grossWeight !== null &&
      !isNum(r.grossWeight)
    )
      errors.push(`${l}.grossWeight must be a number`);
  });
}

function rollsToInventoryRows(rolls, item, invoiceId, itemId) {
  return rolls.map((r) => {
    const row = {
      productId: item.productId,
      rollId: str(r.rollId),
      netWeight: Number(r.netWeight),
      purchaseInvoiceId: invoiceId,
      purchaseInvoiceItemId: itemId,
    };
    const width = r.width ?? item.width;
    const micron = r.micron ?? item.micron;
    if (isNum(width)) row.width = Number(width);
    if (isNum(micron)) row.micron = Number(micron);
    if (isNum(r.grossWeight)) row.grossWeight = Number(r.grossWeight);
    if (isNum(r.mtr)) row.mtr = Number(r.mtr);
    if (str(r.type)) row.type = str(r.type);
    return row;
  });
}

async function assertRollIdsFree(rollIds) {
  const seen = new Set();
  const dupes = new Set();
  rollIds.forEach((id) => (seen.has(id) ? dupes.add(id) : seen.add(id)));
  if (dupes.size)
    throw new ServiceError(400, "Duplicate rollIds in request", [...dupes]);

  const existing = await prisma.inventory.findMany({
    where: { rollId: { in: rollIds } },
    select: { rollId: true },
  });
  if (existing.length)
    throw new ServiceError(
      409,
      "Some rollIds already exist in inventory",
      existing.map((e) => e.rollId),
    );
}

// ---------- CREATE ----------
function validateCreate(body) {
  const errors = [];

  if (!str(body.invoiceNumber)) errors.push("invoiceNumber is required");
  if (!str(body.supplierId)) errors.push("supplierId is required");
  if (!body.invoiceDate || isNaN(new Date(body.invoiceDate)))
    errors.push("invoiceDate is required and must be a valid date");
  if (body.dueDate && isNaN(new Date(body.dueDate)))
    errors.push("dueDate must be a valid date");

  for (const f of ["otherCharges", "discount", "cgst", "sgst", "igst"]) {
    if (body[f] !== undefined && (!isNum(body[f]) || Number(body[f]) < 0))
      errors.push(`${f} must be a non-negative number`);
  }
  if (body.roundOff !== undefined && !isNum(body.roundOff))
    errors.push("roundOff must be a number");
  if (Number(body.igst) > 0 && (Number(body.cgst) > 0 || Number(body.sgst) > 0))
    errors.push("Use either IGST or CGST+SGST, not both");

  if (!Array.isArray(body.items) || body.items.length === 0) {
    errors.push("items must be a non-empty array");
  } else {
    body.items.forEach((it, i) => {
      const l = `items[${i}]`;
      if (!str(it.name)) errors.push(`${l}.name is required`);
      if (!str(it.productId) && Array.isArray(it.rolls) && it.rolls.length)
        errors.push(`${l}: productId is required to register inventory rolls`);
      if (!isNum(it.quantity) || Number(it.quantity) <= 0)
        errors.push(`${l}.quantity must be greater than 0`);
      if (!isNum(it.unitPrice) || Number(it.unitPrice) < 0)
        errors.push(`${l}.unitPrice must be a non-negative number`);

      if (it.rolls !== undefined) {
        const before = errors.length;
        validateRolls(it.rolls, l, errors);
        if (errors.length === before && it.rolls.length && isNum(it.quantity)) {
          const sum = it.rolls.reduce((s, r) => s + Number(r.netWeight), 0);
          if (Math.abs(sum - Number(it.quantity)) > WEIGHT_TOLERANCE)
            errors.push(
              `${l}: sum of roll netWeight (${sum.toFixed(3)}) does not match quantity (${Number(it.quantity)})`,
            );
        }
      }
    });
  }
  return errors;
}

async function createPurchaseInvoice(body, userId) {
  const errors = validateCreate(body);
  if (errors.length) throw new ServiceError(400, "Validation failed", errors);

  const invoiceNumber = str(body.invoiceNumber);
  const supplierId = str(body.supplierId);

  const supplier = await prisma.supplier.findUnique({
    where: { id: supplierId },
  });
  if (!supplier) throw new ServiceError(404, "Supplier not found");
  if (!supplier.isActive) throw new ServiceError(400, "Supplier is inactive");

  const dupInvoice = await prisma.purchaseInvoice.findUnique({
    where: { supplierId_invoiceNumber: { supplierId, invoiceNumber } },
    select: { id: true },
  });
  if (dupInvoice)
    throw new ServiceError(
      409,
      "This supplier already has an invoice with this number",
    );

  const allRollIds = body.items.flatMap((it) =>
    (it.rolls || []).map((r) => str(r.rollId)),
  );
  if (allRollIds.length) await assertRollIdsFree(allRollIds);

  // Server computes every amount; client totals are ignored
  const items = body.items.map((it) => ({
    ...it,
    totalPrice: D(it.quantity).mul(D(it.unitPrice)).toDecimalPlaces(2),
  }));
  const subTotal = items.reduce((s, it) => s.add(it.totalPrice), D(0));
  const amounts = {
    subTotal,
    otherCharges: D(body.otherCharges),
    discount: D(body.discount),
    cgst: D(body.cgst),
    sgst: D(body.sgst),
    igst: D(body.igst),
    roundOff: D(body.roundOff),
  };
  const grandTotal = computeGrandTotal(amounts);
  if (grandTotal.lt(0))
    throw new ServiceError(400, "Grand total cannot be negative");

  const invoiceDate = new Date(body.invoiceDate);

  return prisma.$transaction(
    async (tx) => {
      const invoice = await tx.purchaseInvoice.create({
        data: {
          invoiceNumber,
          supplierId,
          invoiceDate,
          dueDate: body.dueDate ? new Date(body.dueDate) : null,
          financialYear: getFinancialYear(invoiceDate),
          ...amounts,
          grandTotal,
          paidAmount: 0,
          pendingAmount: grandTotal,
          paymentStatus: "UNPAID",
          ewbNo: str(body.ewbNo) ?? null,
          transporterId: str(body.transporterId) ?? null,
          vehicleNumber: str(body.vehicleNumber) ?? null,
          attachmentUrl: str(body.attachmentUrl) ?? null,
          notes: str(body.notes) ?? null,
          receiptStatus: body.receiptStatus || "PENDING",
          receivedAt: body.receivedAt ? new Date(body.receivedAt) : null,
          createdBy: userId ?? null,
        },
      });

      for (const it of items) {
        const item = await tx.purchaseInvoiceItem.create({
          data: {
            purchaseInvoice: { connect: { id: invoice.id } },
            productId: str(it.productId) ?? null,
            name: str(it.name),
            hsnCode: str(it.hsnCode) ?? null,
            width: isNum(it.width) ? Number(it.width) : null,
            micron: isNum(it.micron) ? Number(it.micron) : null,
            quantity: D(it.quantity),
            unitPrice: D(it.unitPrice),
            totalPrice: it.totalPrice,
          },
        });
        if (it.rolls && it.rolls.length) {
          await tx.inventory.createMany({
            data: rollsToInventoryRows(it.rolls, it, invoice.id, item.id),
          });
        }
      }

      return tx.purchaseInvoice.findUnique({
        where: { id: invoice.id },
        include: {
          supplier: { select: { id: true, name: true, gstin: true } },
          items: { include: { inventory: true } },
        },
      });
    },
    { timeout: 30000 },
  );
}

// ---------- LIST ----------
async function listPurchaseInvoices(query) {
  const page = Math.max(parseInt(query.page) || 1, 1);
  const limit = Math.min(Math.max(parseInt(query.limit) || 20, 1), 100);
  const {
    supplierId,
    paymentStatus,
    receiptStatus,
    financialYear,
    from,
    to,
    search,
  } = query;

  const where = {};
  if (supplierId) where.supplierId = supplierId;
  if (paymentStatus) where.paymentStatus = paymentStatus;
  if (receiptStatus) where.receiptStatus = receiptStatus;
  if (financialYear) where.financialYear = financialYear;
  if (from || to) {
    where.invoiceDate = {};
    if (from) where.invoiceDate.gte = new Date(from);
    if (to) where.invoiceDate.lte = new Date(to);
  }
  if (search && String(search).trim())
    where.invoiceNumber = {
      contains: String(search).trim(),
      mode: "insensitive",
    };

  const [total, data] = await Promise.all([
    prisma.purchaseInvoice.count({ where }),
    prisma.purchaseInvoice.findMany({
      where,
      orderBy: { invoiceDate: "desc" },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        supplier: { select: { id: true, name: true, gstin: true } },
        _count: { select: { items: true, inventory: true } },
      },
    }),
  ]);

  return {
    data,
    pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
  };
}

// ---------- READ ONE ----------
async function getPurchaseInvoiceById(id) {
  const invoice = await prisma.purchaseInvoice.findUnique({
    where: { id },
    include: {
      supplier: true,
      items: { include: { inventory: true } },
    },
  });
  if (!invoice) throw new ServiceError(404, "Purchase invoice not found");
  return invoice;
}

// ---------- UPDATE (header, charges, logistics only; items are not editable) ----------
async function updatePurchaseInvoice(id, body) {
  const existing = await prisma.purchaseInvoice.findUnique({ where: { id } });
  if (!existing) throw new ServiceError(404, "Purchase invoice not found");

  const errors = [];
  const data = {};

  for (const f of ["otherCharges", "discount", "cgst", "sgst", "igst"]) {
    if (body[f] !== undefined) {
      if (!isNum(body[f]) || Number(body[f]) < 0)
        errors.push(`${f} must be a non-negative number`);
      else data[f] = D(body[f]);
    }
  }
  if (body.roundOff !== undefined) {
    if (!isNum(body.roundOff)) errors.push("roundOff must be a number");
    else data.roundOff = D(body.roundOff);
  }
  if (body.dueDate !== undefined) {
    if (body.dueDate && isNaN(new Date(body.dueDate)))
      errors.push("dueDate is invalid");
    else data.dueDate = body.dueDate ? new Date(body.dueDate) : null;
  }
  if (body.receivedAt !== undefined) {
    if (body.receivedAt && isNaN(new Date(body.receivedAt)))
      errors.push("receivedAt is invalid");
    else data.receivedAt = body.receivedAt ? new Date(body.receivedAt) : null;
  }
  for (const f of [
    "ewbNo",
    "transporterId",
    "vehicleNumber",
    "attachmentUrl",
    "notes",
  ]) {
    if (body[f] !== undefined) data[f] = str(body[f]);
  }
  if (body.receiptStatus !== undefined) {
    if (
      !["PENDING", "IN_TRANSIT", "RECEIVED", "CANCELLED"].includes(
        body.receiptStatus,
      )
    )
      errors.push("receiptStatus is invalid");
    else data.receiptStatus = body.receiptStatus;
  }

  const merged = { ...existing, ...data };
  if (merged.igst.gt(0) && (merged.cgst.gt(0) || merged.sgst.gt(0)))
    errors.push("Use either IGST or CGST+SGST, not both");
  if (errors.length) throw new ServiceError(400, "Validation failed", errors);
  if (Object.keys(data).length === 0)
    throw new ServiceError(400, "No fields to update");

  // Recalculate totals whenever an amount field changed
  const amountChanged = [
    "otherCharges",
    "discount",
    "cgst",
    "sgst",
    "igst",
    "roundOff",
  ].some((f) => data[f] !== undefined);
  if (amountChanged) {
    const grandTotal = computeGrandTotal(merged);
    if (grandTotal.lt(0))
      throw new ServiceError(400, "Grand total cannot be negative");
    data.grandTotal = grandTotal;
    data.pendingAmount = grandTotal.sub(existing.paidAmount);
    data.paymentStatus = derivePaymentStatus(existing.paidAmount, grandTotal);
  }

  return prisma.purchaseInvoice.update({
    where: { id },
    data,
    include: { supplier: { select: { id: true, name: true, gstin: true } } },
  });
}

// ---------- ASSIGN PRODUCT to a previously unassigned historical line ----------
async function assignProductToItem(invoiceId, itemId, body) {
  const productId = str(body.productId);
  if (!productId) throw new ServiceError(400, "productId is required");
  const item = await prisma.purchaseInvoiceItem.findFirst({
    where: { id: itemId, purchaseInvoiceId: invoiceId },
  });
  if (!item) throw new ServiceError(404, "Item not found on this purchase invoice");
  if (item.productId) throw new ServiceError(409, "A product is already assigned to this item");
  return prisma.purchaseInvoiceItem.update({
    where: { id: itemId },
    data: { productId, ...(str(body.name) ? { name: str(body.name) } : {}), ...(str(body.hsnCode) ? { hsnCode: str(body.hsnCode) } : {}) },
  });
}

// ---------- ADD ROLLS to an existing line item (goods received later) ----------
async function addRollsToItem(invoiceId, itemId, rolls) {
  const item = await prisma.purchaseInvoiceItem.findFirst({
    where: { id: itemId, purchaseInvoiceId: invoiceId },
  });
  if (!item)
    throw new ServiceError(404, "Item not found on this purchase invoice");
  if (!item.productId)
    throw new ServiceError(400, "Assign a product before registering inventory rolls");

  const errors = [];
  if (!Array.isArray(rolls) || rolls.length === 0)
    throw new ServiceError(400, "rolls must be a non-empty array");
  validateRolls(rolls, "body", errors);
  if (errors.length) throw new ServiceError(400, "Validation failed", errors);

  await assertRollIdsFree(rolls.map((r) => str(r.rollId)));

  const agg = await prisma.inventory.aggregate({
    where: { purchaseInvoiceItemId: itemId },
    _sum: { netWeight: true },
  });
  const already = agg._sum.netWeight || 0;
  const incoming = rolls.reduce((s, r) => s + Number(r.netWeight), 0);
  if (already + incoming > Number(item.quantity) + WEIGHT_TOLERANCE)
    throw new ServiceError(
      400,
      `Total roll weight (${(already + incoming).toFixed(3)}) would exceed item quantity (${item.quantity})`,
    );

  const rows = rollsToInventoryRows(
    rolls,
    { productId: item.productId, width: item.width, micron: item.micron },
    invoiceId,
    itemId,
  );
  const result = await prisma.inventory.createMany({ data: rows });
  return { created: result.count };
}

// ---------- DELETE ----------
async function deletePurchaseInvoice(id) {
  const invoice = await prisma.purchaseInvoice.findUnique({
    where: { id },
    include: { inventory: { select: { rollId: true, status: true } } },
  });
  if (!invoice) throw new ServiceError(404, "Purchase invoice not found");

  if (invoice.paidAmount.gt(0))
    throw new ServiceError(
      409,
      "Cannot delete an invoice that has payments recorded",
    );

  const notAvailable = invoice.inventory.filter(
    (r) => r.status !== "available",
  );
  if (notAvailable.length)
    throw new ServiceError(
      409,
      "Some rolls from this invoice are no longer available (sold/used), so it cannot be deleted",
      notAvailable.map((r) => r.rollId),
    );

  await prisma.$transaction(async (tx) => {
    await tx.inventory.deleteMany({ where: { purchaseInvoiceId: id } });
    await tx.purchaseInvoice.delete({ where: { id } }); // items cascade
  });
}

module.exports = {
  ServiceError,
  createPurchaseInvoice,
  listPurchaseInvoices,
  getPurchaseInvoiceById,
  updatePurchaseInvoice,
  assignProductToItem,
  addRollsToItem,
  deletePurchaseInvoice,
};
