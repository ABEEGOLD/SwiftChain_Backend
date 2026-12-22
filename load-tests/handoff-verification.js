#!/usr/bin/env node

/*
 * Concurrency and anti-replay load test for POST /api/v1/deliveries/:id/handoff/verify.
 *
 * Drives concurrent handoff verification requests against the Express app backed
 * by MongoDB:
 *   1. Distinct-token concurrency: verifies N distinct deliveries/tokens in parallel,
 *      asserting 100% 200 OK, 0 5xx responses, p95 latency within bounds, and no
 *      cross-token interference.
 *   2. Single-token race condition: fires M concurrent scan requests for the same
 *      delivery/token, asserting exactly 1 winner (200 OK), M - 1 rejections (409),
 *      0 5xx responses, and single-use persistence.
 *
 * Usage (after `pnpm run build`):
 *   node load-tests/handoff-verification.js                         # full load (200 distinct, 25 race)
 *   node load-tests/handoff-verification.js --ci                    # CI-friendly reduced variant (50 distinct, 10 race)
 *   node load-tests/handoff-verification.js --deliveries 100 --race-concurrency 20 --max-p95-ms 1500
 */

const http = require('node:http');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const dotenv = require('dotenv');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

process.env.NODE_ENV = process.env.NODE_ENV || 'test';
process.env.JWT_SECRET =
  process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 16
    ? process.env.JWT_SECRET
    : 'handoff-load-test-jwt-secret-key';
process.env.QR_TOKEN_SECRET =
  process.env.QR_TOKEN_SECRET && process.env.QR_TOKEN_SECRET.length >= 16
    ? process.env.QR_TOKEN_SECRET
    : process.env.JWT_SECRET;

const app = require('../dist/src/app').default;
const AuditLog = require('../dist/src/models/AuditLog').default;
const DeliveryModule = require('../dist/src/models/Delivery');
const Delivery = DeliveryModule.default;
const { DeliveryStatus } = DeliveryModule;
const User = require('../dist/src/models/User').default;
const {
  generateV1QrToken,
  generateV2QrToken,
  hashQrToken,
} = require('../dist/src/services/qrTokenService');

const isCi = process.argv.includes('--ci');

const option = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
};

const parsePositiveInteger = (name, raw, fallback) => {
  const parsed = Number(raw ?? fallback);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
};

const deliveryCount = parsePositiveInteger(
  'HANDOFF_LOAD_DELIVERIES',
  option('--deliveries', process.env.HANDOFF_LOAD_DELIVERIES),
  isCi ? 50 : 200,
);
const raceConcurrency = parsePositiveInteger(
  'HANDOFF_LOAD_RACE_CONCURRENCY',
  option('--race-concurrency', process.env.HANDOFF_LOAD_RACE_CONCURRENCY),
  isCi ? 10 : 25,
);
const maxP95Ms = parsePositiveInteger(
  'HANDOFF_LOAD_MAX_P95_MS',
  option('--max-p95-ms', process.env.HANDOFF_LOAD_MAX_P95_MS),
  10000,
);

const percentile = (sorted, p) => {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
};

const postJson = (baseUrl, pathname, token, body) =>
  new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const url = new URL(pathname, baseUrl);
    const started = performance.now();
    const req = http.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          const latencyMs = performance.now() - started;
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: res.statusCode ?? 0, latencyMs, body: parsed });
        });
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });

const connectMongo = async () => {
  const configuredUri = process.env.HANDOFF_LOAD_MONGODB_URI || process.env.MONGODB_URI || '';
  if (configuredUri) {
    const dbName = `swiftchain_handoff_load_${process.pid}_${Date.now()}`;
    await mongoose.connect(configuredUri, { dbName });
    return async () => {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    };
  }

  const { MongoMemoryServer } = require('mongodb-memory-server');
  const mongoServer = await MongoMemoryServer.create();
  await mongoose.connect(mongoServer.getUri());
  return async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  };
};

const run = async () => {
  const cleanupMongo = await connectMongo();
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const user = await User.create({
      firstName: 'Handoff',
      lastName: 'LoadTester',
      email: `handoff-load-${Date.now()}@example.com`,
      password: 'Password123!',
      role: 'driver',
    });

    const authToken = jwt.sign(
      { userId: user._id.toString(), role: 'driver' },
      process.env.JWT_SECRET,
      { expiresIn: '1h' },
    );

    const deliveries = [];
    const tokens = [];
    const expiresAt = new Date(Date.now() + 120_000);

    for (let i = 0; i < deliveryCount; i += 1) {
      const id = new mongoose.Types.ObjectId();
      const token =
        i % 2 === 0 ? generateV2QrToken(id.toString()) : generateV1QrToken(id.toString());
      tokens.push(token);
      deliveries.push({
        _id: id,
        driverId: user._id.toString(),
        trackingNumber: `LOAD-HANDOFF-${Date.now()}-${i}`,
        status: DeliveryStatus.IN_PROGRESS,
        customer: { name: `Customer ${i}`, phone: '+10000000000' },
        pickup: { address: '100 Origin Way' },
        dropoff: { address: '200 Destination Ave' },
        package: { description: 'Load test parcel', weight: 2 },
        deliveryFee: 25,
        escrowAmount: 25,
        handoffTokenHash: hashQrToken(token),
        handoffTokenExpiresAt: expiresAt,
      });
    }

    await Delivery.insertMany(deliveries);

    // Phase 1: Concurrent distinct-token verifications
    const distinctResponses = await Promise.all(
      deliveries.map((d, idx) =>
        postJson(baseUrl, `/api/v1/deliveries/${d._id}/handoff/verify`, authToken, {
          token: tokens[idx],
        }),
      ),
    );

    const distinct5xx = distinctResponses.filter((r) => r.status >= 500).length;
    const distinct200 = distinctResponses.filter((r) => r.status === 200).length;
    const distinctLatencies = distinctResponses.map((r) => r.latencyMs).sort((a, b) => a - b);
    const p95Ms = percentile(distinctLatencies, 95);

    if (distinct5xx > 0) {
      throw new Error(`Observed ${distinct5xx} 5xx responses during distinct concurrency phase`);
    }
    if (distinct200 !== deliveryCount) {
      throw new Error(`Expected ${deliveryCount} 200 responses, got ${distinct200}`);
    }
    if (p95Ms > maxP95Ms) {
      throw new Error(`p95 latency ${p95Ms.toFixed(1)}ms exceeded max ${maxP95Ms}ms`);
    }

    // Verify no cross-token interference (every delivery marked used)
    const verifiedCount = await Delivery.countDocuments({
      _id: { $in: deliveries.map((d) => d._id) },
      handoffTokenUsedAt: { $exists: true },
    });
    if (verifiedCount !== deliveryCount) {
      throw new Error(
        `Expected ${deliveryCount} persisted handoffTokenUsedAt, got ${verifiedCount}`,
      );
    }

    // Phase 2: Single-token anti-replay race condition
    const raceDeliveryId = new mongoose.Types.ObjectId();
    const raceToken = generateV2QrToken(raceDeliveryId.toString());
    await Delivery.create({
      _id: raceDeliveryId,
      driverId: user._id.toString(),
      trackingNumber: `LOAD-RACE-${Date.now()}`,
      status: DeliveryStatus.IN_PROGRESS,
      customer: { name: 'Race Customer', phone: '+10000000001' },
      pickup: { address: '100 Origin Way' },
      dropoff: { address: '200 Destination Ave' },
      package: { description: 'Race parcel', weight: 1 },
      deliveryFee: 15,
      escrowAmount: 15,
      handoffTokenHash: hashQrToken(raceToken),
      handoffTokenExpiresAt: expiresAt,
    });

    const raceResponses = await Promise.all(
      Array.from({ length: raceConcurrency }, () =>
        postJson(baseUrl, `/api/v1/deliveries/${raceDeliveryId}/handoff/verify`, authToken, {
          token: raceToken,
        }),
      ),
    );

    const race5xx = raceResponses.filter((r) => r.status >= 500).length;
    const race200 = raceResponses.filter((r) => r.status === 200).length;
    const race409 = raceResponses.filter((r) => r.status === 409).length;

    if (race5xx > 0) {
      throw new Error(`Observed ${race5xx} 5xx responses during anti-replay race`);
    }
    if (race200 !== 1 || race409 !== raceConcurrency - 1) {
      throw new Error(
        `Anti-replay race failed: expected 1x 200 and ${
          raceConcurrency - 1
        }x 409, got ${race200}x 200 and ${race409}x 409`,
      );
    }

    const summary = {
      mode: isCi ? 'ci' : 'full',
      distinctDeliveries: deliveryCount,
      distinct200,
      distinct5xx,
      p95LatencyMs: Number(p95Ms.toFixed(2)),
      maxP95Ms,
      raceConcurrency,
      raceWinners: race200,
      raceConflicts: race409,
      race5xx,
    };
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await AuditLog.deleteMany({});
    await new Promise((resolve) => server.close(resolve));
    await cleanupMongo();
  }
};

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
