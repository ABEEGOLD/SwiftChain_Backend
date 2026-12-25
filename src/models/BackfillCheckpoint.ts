import { Schema, model } from 'mongoose';

// A separate collection prevents historical work from moving the live cursor.
export const BackfillCheckpoint = model(
  'BackfillCheckpoint',
  new Schema(
    {
      _id: { type: String, required: true },
      lastLedger: { type: Number, required: true },
    },
    { timestamps: true },
  ),
);
