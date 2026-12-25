const service = require("../services/purchaseInvoice.service");

// Maps service + Prisma errors to HTTP responses
function handleError(res, err) {
  if (err instanceof service.ServiceError) {
    return res.status(err.status).json({
      success: false,
      message: err.message,
      ...(err.errors ? { errors: err.errors } : {}),
    });
  }
  if (err.code === "P2002")
    return res.status(409).json({
      success: false,
      message: "Duplicate value violates a unique constraint",
    });
  if (err.code === "P2025")
    return res
      .status(404)
      .json({ success: false, message: "Record not found" });
  if (err.code === "P2003")
    return res.status(409).json({
      success: false,
      message: "Record is referenced by other records",
    });

  console.error("PurchaseInvoice API error:", err);
  return res
    .status(500)
    .json({ success: false, message: "Internal server error" });
}

// Adjust to however your auth middleware attaches the user
const getUserId = (req) => req.user?.id || req.user?._id?.toString() || null;

// POST /purchase-invoices
exports.createPurchaseInvoice = async (req, res) => {
  try {
    const invoice = await service.createPurchaseInvoice(
      req.body,
      getUserId(req),
    );
    return res.status(201).json({ success: true, data: invoice });
  } catch (err) {
    return handleError(res, err);
  }
};

// GET /purchase-invoices
exports.getPurchaseInvoices = async (req, res) => {
  // console.log("Query parameters received:", req.query);
  try {
    const result = await service.listPurchaseInvoices(req.query);
    return res.json({ success: true, ...result });
  } catch (err) {
    return handleError(res, err);
  }
};

// GET /purchase-invoices/:id
exports.getPurchaseInvoiceById = async (req, res) => {
  try {
    const invoice = await service.getPurchaseInvoiceById(req.params.id);
    return res.json({ success: true, data: invoice });
  } catch (err) {
    return handleError(res, err);
  }
};

// PATCH /purchase-invoices/:id
exports.updatePurchaseInvoice = async (req, res) => {
  try {
    const invoice = await service.updatePurchaseInvoice(
      req.params.id,
      req.body,
    );
    return res.json({ success: true, data: invoice });
  } catch (err) {
    return handleError(res, err);
  }
};

// PATCH /purchase-invoices/:id/items/:itemId/product
exports.assignProductToItem = async (req, res) => {
  try {
    const item = await service.assignProductToItem(
      req.params.id,
      req.params.itemId,
      req.body,
    );
    return res.json({ success: true, data: item });
  } catch (err) {
    return handleError(res, err);
  }
};

// POST /purchase-invoices/:id/items/:itemId/rolls
exports.addRollsToItem = async (req, res) => {
  try {
    const result = await service.addRollsToItem(
      req.params.id,
      req.params.itemId,
      req.body.rolls,
    );
    return res.status(201).json({ success: true, data: result });
  } catch (err) {
    return handleError(res, err);
  }
};

// DELETE /purchase-invoices/:id
exports.deletePurchaseInvoice = async (req, res) => {
  try {
    await service.deletePurchaseInvoice(req.params.id);
    return res.json({ success: true, message: "Purchase invoice deleted" });
  } catch (err) {
    return handleError(res, err);
  }
};
