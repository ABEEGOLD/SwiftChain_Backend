import { Router } from 'express';
import multer from 'multer';
import { StatusCodes } from 'http-status-codes';
import authenticate from '../middleware/authenticate';
import {
  uploadProofOfDeliveryHandler,
  getProofOfDeliveryHandler,
  verifyProofOfDeliveryHandler,
  shareProofOfDeliveryHandler,
  getSharedProofOfDeliveryHandler,
  revokeProofShareLinkHandler,
} from '../controllers/proofOfDeliveryController';
import { ALLOWED_PROOF_MIME_TYPES } from '../services/proofOfDeliveryService';
import env from '../config/env';
import AppError from '../utils/AppError';

const router = Router();

// Buffered in memory and handed to the storage driver inside the service
// layer, matching the evidence-upload pattern in routes/uploadRoutes.ts.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: env.PROOF_OF_DELIVERY_MAX_SIZE_MB * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (
      !ALLOWED_PROOF_MIME_TYPES.includes(file.mimetype as (typeof ALLOWED_PROOF_MIME_TYPES)[number])
    ) {
      cb(
        new AppError(
          `Unsupported file type "${file.mimetype}".`,
          StatusCodes.UNSUPPORTED_MEDIA_TYPE,
        ),
      );
      return;
    }
    cb(null, true);
  },
});

/**
 * @openapi
 * /v1/deliveries/proof/share/{shareId}:
 *   get:
 *     tags: [Deliveries]
 *     summary: View a shared proof-of-delivery record using a public share link
 *     parameters:
 *       - in: path
 *         name: shareId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Shared proof of delivery retrieved
 *       404:
 *         $ref: '#/components/responses/NotFound'
 *       410:
 *         description: Share link expired or revoked
 */
router.get('/proof/share/:shareId', getSharedProofOfDeliveryHandler);

router.use(authenticate);

/**
 * @route   POST /api/v1/deliveries/:id/proof-of-delivery
 * @desc    Upload the image proving a delivery was completed
 * @access  The assigned driver, or an admin
 */
router.post('/:id/proof-of-delivery', upload.single('file'), uploadProofOfDeliveryHandler);

/**
 * @route   GET /api/v1/deliveries/:id/proof-of-delivery
 * @desc    Fetch the proof-of-delivery record (with handoff confirmation
 *          and completion attestation) for a delivery
 * @access  Delivery participants, or an admin
 */
router.get('/:id/proof-of-delivery', getProofOfDeliveryHandler);

/**
 * @openapi
 * /v1/deliveries/{id}/proof/share:
 *   post:
 *     tags: [Deliveries]
 *     summary: Create a public share link for a delivery's proof of delivery
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       201:
 *         description: Share link created
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.post('/:id/proof/share', shareProofOfDeliveryHandler);

/**
 * @openapi
 * /v1/deliveries/{id}/proof/share/{shareId}:
 *   delete:
 *     tags: [Deliveries]
 *     summary: Revoke a proof-of-delivery share link
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *       - in: path
 *         name: shareId
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Share link revoked
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         $ref: '#/components/responses/NotFound'
 */
router.delete('/:id/proof/share/:shareId', revokeProofShareLinkHandler);

export default router;
