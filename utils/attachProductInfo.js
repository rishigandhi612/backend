// backend/utils/attachProductInfo.js
const product = require("../models/product.models"); // adjust path/name to your Mongoose product model

/**
 * Build Map<productId(string), { name, hsnCode }> from the already-populated
 * invoice products, so we usually need zero extra DB calls.
 */
const buildProductMap = (invoiceProducts = []) => {
  const map = new Map();
  invoiceProducts.forEach((line) => {
    const prod = line.product;
    if (prod && prod._id) {
      map.set(String(prod._id), {
        name: prod.name,
        hsnCode: prod.hsn_code ?? null,
      });
    }
  });
  return map;
};

/**
 * Adds productName + hsnCode to every inventory item.
 * Falls back to one batched Product query for any productId
 * that isn't present in invoice.products.
 */
const attachProductInfo = async (inventoryItems = [], invoiceProducts = []) => {
  const map = buildProductMap(invoiceProducts);

  const missingIds = [
    ...new Set(
      inventoryItems
        .map((i) => String(i.productId))
        .filter((id) => !map.has(id)),
    ),
  ];

  if (missingIds.length) {
    const found = await product
      .find({ _id: { $in: missingIds } })
      .select("name hsn_code")
      .lean();
    found.forEach((p) =>
      map.set(String(p._id), { name: p.name, hsnCode: p.hsn_code ?? null }),
    );
  }

  return inventoryItems.map((item) => {
    const info = map.get(String(item.productId));
    return {
      ...item,
      productName: info?.name ?? null,
      hsnCode: info?.hsnCode ?? null,
    };
  });
};

module.exports = { attachProductInfo };
