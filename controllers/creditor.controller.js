const prisma = require("../config/prisma");

// ---------- helpers ----------
const GSTIN_REGEX = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PINCODE_REGEX = /^[1-9][0-9]{5}$/;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_REGEX = /^[0-9+\-\s()]{7,15}$/;

// "" / whitespace -> null, undefined stays undefined (so PATCH skips it)
const clean = (v) => {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
};

// Normalises + validates body. Returns { data, errors }
function buildSupplierData(body, { partial = false } = {}) {
  const errors = [];
  const data = {};

  const fields = [
    "name",
    "gstin",
    "addressLine1",
    "addressLine2",
    "city",
    "state",
    "stateCode",
    "pincode",
    "email",
    "phone",
  ];
  for (const f of fields) {
    if (body[f] !== undefined) data[f] = clean(body[f]);
  }
  if (body.isActive !== undefined) data.isActive = Boolean(body.isActive);

  if (!partial && !data.name) errors.push("name is required");
  if (partial && body.name !== undefined && !data.name)
    errors.push("name cannot be empty");

  if (data.gstin) {
    data.gstin = data.gstin.toUpperCase();
    if (!GSTIN_REGEX.test(data.gstin)) errors.push("gstin is invalid");
    else if (data.stateCode === undefined || data.stateCode === null) {
      data.stateCode = data.gstin.slice(0, 2); // first 2 digits = GST state code
    }
  }

  if (data.pincode && !PINCODE_REGEX.test(data.pincode))
    errors.push("pincode must be a 6 digit number");
  if (data.email) {
    data.email = data.email.toLowerCase();
    if (!EMAIL_REGEX.test(data.email)) errors.push("email is invalid");
  }
  if (data.phone && !PHONE_REGEX.test(data.phone))
    errors.push("phone is invalid");

  return { data, errors };
}

// Maps Prisma errors to HTTP responses
function handleError(res, err) {
  if (err.code === "P2002") {
    const target = Array.isArray(err.meta?.target)
      ? err.meta.target.join(", ")
      : err.meta?.target;
    return res.status(409).json({
      success: false,
      message: `A supplier with this ${target || "value"} already exists`,
    });
  }
  if (err.code === "P2025")
    return res
      .status(404)
      .json({ success: false, message: "Supplier not found" });
  if (err.code === "P2003")
    return res.status(409).json({
      success: false,
      message: "Supplier is referenced by other records",
    });

  console.error("Supplier API error:", err);
  return res
    .status(500)
    .json({ success: false, message: "Internal server error" });
}

// ---------- controllers ----------

// POST /suppliers
exports.createSupplier = async (req, res) => {
  try {
    const { data, errors } = buildSupplierData(req.body);
    if (errors.length) return res.status(400).json({ success: false, errors });

    const supplier = await prisma.supplier.create({ data });
    return res.status(201).json({ success: true, data: supplier });
  } catch (err) {
    return handleError(res, err);
  }
};

// GET /suppliers?search=&isActive=&page=&limit=
exports.getSuppliers = async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 20, 1), 100);
    const { search, isActive } = req.query;

    const where = {};
    if (isActive === "true") where.isActive = true;
    if (isActive === "false") where.isActive = false;
    if (search && String(search).trim()) {
      const q = String(search).trim();
      where.OR = [
        { name: { contains: q, mode: "insensitive" } },
        { gstin: { contains: q, mode: "insensitive" } },
        { city: { contains: q, mode: "insensitive" } },
        { phone: { contains: q } },
        { email: { contains: q, mode: "insensitive" } },
      ];
    }

    const [total, suppliers] = await Promise.all([
      prisma.supplier.count({ where }),
      prisma.supplier.findMany({
        where,
        orderBy: { name: "asc" },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);

    return res.json({
      success: true,
      data: suppliers,
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  } catch (err) {
    return handleError(res, err);
  }
};

// GET /suppliers/:id
exports.getSupplierById = async (req, res) => {
  try {
    const supplier = await prisma.supplier.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { purchaseInvoices: true } } },
    });
    if (!supplier)
      return res
        .status(404)
        .json({ success: false, message: "Supplier not found" });

    return res.json({ success: true, data: supplier });
  } catch (err) {
    return handleError(res, err);
  }
};

// PATCH /suppliers/:id
exports.updateSupplier = async (req, res) => {
  try {
    const { data, errors } = buildSupplierData(req.body, { partial: true });
    if (errors.length) return res.status(400).json({ success: false, errors });
    if (Object.keys(data).length === 0)
      return res
        .status(400)
        .json({ success: false, message: "No fields to update" });

    const supplier = await prisma.supplier.update({
      where: { id: req.params.id },
      data,
    });
    return res.json({ success: true, data: supplier });
  } catch (err) {
    return handleError(res, err);
  }
};

// DELETE /suppliers/:id
// Hard-deletes only if the supplier has no purchase invoices.
// Otherwise 409; use PATCH { isActive: false } to deactivate instead.
exports.deleteSupplier = async (req, res) => {
  try {
    const supplier = await prisma.supplier.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { purchaseInvoices: true } } },
    });
    if (!supplier)
      return res
        .status(404)
        .json({ success: false, message: "Supplier not found" });

    if (supplier._count.purchaseInvoices > 0) {
      return res.status(409).json({
        success: false,
        message: `Supplier has ${supplier._count.purchaseInvoices} purchase invoice(s) and cannot be deleted. Deactivate it instead.`,
      });
    }

    await prisma.supplier.delete({ where: { id: req.params.id } });
    return res.json({ success: true, message: "Supplier deleted" });
  } catch (err) {
    return handleError(res, err);
  }
};
