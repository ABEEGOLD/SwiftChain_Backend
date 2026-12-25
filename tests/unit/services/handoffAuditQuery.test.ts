import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import AuditLog from '../../../src/models/AuditLog';
import auditService from '../../../src/services/auditService';

const DELIVERY = '507f1f77bcf86cd799439011';
const OTHER_DELIVERY = '507f1f77bcf86cd799439012';

let mongo: MongoMemoryServer;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
});

afterEach(async () => {
  await AuditLog.deleteMany({});
  await auditService.flushHandoffScans();
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

const record = (outcome: 'verified' | 'invalid' | 'expired' | 'reused', overrides = {}) =>
  auditService.recordHandoffScan({
    deliveryId: DELIVERY,
    token: `hash-${outcome}-${Math.random().toString(16).slice(2)}`,
    outcome,
    device: 'jest-device',
    ip: '203.0.113.7',
    ...overrides,
  });

describe('handoff audit trail', () => {
  it('writes every scan attempt with token, outcome, device, IP and timestamp', async () => {
    await record('verified');
    await record('invalid');
    await auditService.flushHandoffScans();

    const entries = await AuditLog.find({ action: 'handoff.scan' }).lean();

    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.targetType).toBe('Delivery');
      expect(entry.meta).toMatchObject({ device: 'jest-device', ip: '203.0.113.7' });
      expect(typeof entry.meta?.tokenHash).toBe('string');
      expect(typeof entry.meta?.timestamp).toBe('string');
      expect(entry.createdAt).toBeInstanceOf(Date);
    }
    expect(entries.map((entry) => entry.meta?.tokenOutcome).sort()).toEqual(['invalid', 'verified']);
  });

  it('batches writes and flushes the remainder on demand', async () => {
    for (let index = 0; index < 5; index += 1) await record('invalid');

    expect(await AuditLog.countDocuments({ action: 'handoff.scan' })).toBe(0);

    await auditService.flushHandoffScans();
    expect(await AuditLog.countDocuments({ action: 'handoff.scan' })).toBe(5);

    await auditService.flushHandoffScans();
    expect(await AuditLog.countDocuments({ action: 'handoff.scan' })).toBe(5);
  });

  it('filters and paginates the admin query', async () => {
    await record('verified');
    await record('invalid');
    await record('reused');
    await record('invalid', { deliveryId: OTHER_DELIVERY });
    await auditService.flushHandoffScans();

    const all = await auditService.listHandoffScans({ page: 1, limit: 10 });
    const invalid = await auditService.listHandoffScans({ page: 1, limit: 10, outcome: 'invalid' });
    const scoped = await auditService.listHandoffScans({
      page: 1,
      limit: 10,
      deliveryId: DELIVERY,
    });
    const page = await auditService.listHandoffScans({ page: 2, limit: 2 });

    expect(all.total).toBe(4);
    expect(invalid.items).toHaveLength(2);
    expect(invalid.items.every((item) => item.meta?.tokenOutcome === 'invalid')).toBe(true);
    expect(scoped.total).toBe(3);
    expect(page).toMatchObject({ page: 2, limit: 2 });
    expect(page.items).toHaveLength(2);
  });

  it('counts repeated failures per delivery for anomaly visibility', async () => {
    await record('invalid');
    await record('expired');
    await record('verified');
    await record('invalid', { deliveryId: OTHER_DELIVERY });
    await auditService.flushHandoffScans();

    await expect(auditService.countRepeatedFailures(DELIVERY)).resolves.toBe(2);
    await expect(auditService.countRepeatedFailures(DELIVERY, '203.0.113.7')).resolves.toBe(2);
    await expect(auditService.countRepeatedFailures(DELIVERY, '198.51.100.1')).resolves.toBe(0);
  });

  it('clamps admin pagination to safe bounds', async () => {
    const result = await auditService.listHandoffScans({ page: 0, limit: 1000 });

    expect(result).toMatchObject({ page: 1, limit: 100 });
  });
});
