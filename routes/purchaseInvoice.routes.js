const express = require("express");
const router = express.Router();

const controller = require("../controllers/purchaseInvoice.controller");

// Log all incoming requests to this router
router.use((req, res, next) => {
  next();
});

router
  .route("/")
  .post(controller.createPurchaseInvoice)
  .get(controller.getPurchaseInvoices);

router
  .route("/:id")
  .get(controller.getPurchaseInvoiceById)
  .patch(controller.updatePurchaseInvoice)
  .delete(controller.deletePurchaseInvoice);

router.patch("/:id/items/:itemId/product", controller.assignProductToItem);
router.post("/:id/items/:itemId/rolls", controller.addRollsToItem);

module.exports = router;
