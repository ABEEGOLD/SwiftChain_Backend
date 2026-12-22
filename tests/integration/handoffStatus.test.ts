import { StatusCodes } from 'http-status-codes';
import { Types } from 'mongoose';
import AuditLog from '../../src/models/AuditLog';
import Delivery, { DeliveryStatus } from '../../src/models/Delivery';
import Escrow from '../../src/models/Escrow';
import Fleet from '../../src/models/Fleet';
import { UserRole } from '../../src/interfaces/IUser';
import handoffService from '../../src/services/handoffService';

function mockLeanResult<T>(value: T) {
  return {
    select: jest.fn().mockReturnThis(),
    sort: jest.fn().mockReturnThis(),
    lean: jest.fn().mockResolvedValue(value),
  };
}

describe('Handoff verification status API service', () => {
  const deliveryId = new Types.ObjectId().toString();
  const customerId = new Types.ObjectId().toString();
  const driverId = new Types.ObjectId().toString();
  const fleetOwnerId = new Types.ObjectId().toString();
  const outsiderId = new Types.ObjectId().toString();

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns 404 when delivery does not exist', async () => {
    jest.spyOn(Delivery, 'findById').mockReturnValue(mockLeanResult(null) as never);

    await expect(
      handoffService.getHandoffStatus(deliveryId, { userId: customerId, role: UserRole.USER }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.NOT_FOUND });
  });

  it('returns 404 when delivery has no handoff token issued', async () => {
    jest.spyOn(Delivery, 'findById').mockReturnValue(
      mockLeanResult({
        _id: new Types.ObjectId(deliveryId),
        userId: customerId,
        status: DeliveryStatus.IN_PROGRESS,
      }) as never,
    );

    await expect(
      handoffService.getHandoffStatus(deliveryId, { userId: customerId, role: UserRole.USER }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.NOT_FOUND });
  });

  it('enforces participants-only access and rejects cross-tenant lookups with 403', async () => {
    jest.spyOn(Delivery, 'findById').mockReturnValue(
      mockLeanResult({
        _id: new Types.ObjectId(deliveryId),
        userId: customerId,
        driverId,
        handoffTokenHash: 'abc',
        handoffTokenExpiresAt: new Date(Date.now() + 60_000),
      }) as never,
    );
    jest.spyOn(Fleet, 'findOne').mockReturnValue(mockLeanResult(null) as never);

    await expect(
      handoffService.getHandoffStatus(deliveryId, { userId: outsiderId, role: UserRole.USER }),
    ).rejects.toMatchObject({ statusCode: StatusCodes.FORBIDDEN });
  });

  it('allows fleet owner to inspect handoff status for fleet driver', async () => {
    const usedAt = new Date();
    jest.spyOn(Delivery, 'findById').mockReturnValue(
      mockLeanResult({
        _id: new Types.ObjectId(deliveryId),
        userId: customerId,
        driverId,
        contractId: 'C123CONTRACT',
        handoffTokenHash: 'abc',
        handoffTokenExpiresAt: new Date(Date.now() + 60_000),
        handoffTokenUsedAt: usedAt,
        createdAt: new Date(Date.now() - 120_000),
      }) as never,
    );
    jest.spyOn(Fleet, 'findOne').mockReturnValue(
      mockLeanResult({
        _id: new Types.ObjectId(),
        ownerId: new Types.ObjectId(fleetOwnerId),
      }) as never,
    );
    jest.spyOn(AuditLog, 'findOne').mockReturnValue(
      mockLeanResult({
        actor: new Types.ObjectId(driverId),
        meta: { tokenOutcome: 'verified' },
        createdAt: usedAt,
      }) as never,
    );
    jest.spyOn(Escrow, 'findOne').mockReturnValue(
      mockLeanResult({
        contractId: 'C123CONTRACT',
        lastSyncedLedger: 987654,
        releaseTransactionHash: 'txhash123',
        transactions: [],
      }) as never,
    );

    const res = await handoffService.getHandoffStatus(deliveryId, {
      userId: fleetOwnerId,
      role: UserRole.ENTERPRISE,
    });

    expect(res.httpStatus).toBe(StatusCodes.OK);
    expect(res.data.state).toBe('verified');
    expect(res.data.actorId).toBe(driverId);
    expect(res.data.onChainProof).toEqual({
      contractId: 'C123CONTRACT',
      ledgerSequence: 987654,
      transactionHash: 'txhash123',
      confirmationCount: 1,
    });
  });

  it('returns 409 with structured explanation for issued (unverified) and expired tokens', async () => {
    jest.spyOn(Delivery, 'findById').mockReturnValue(
      mockLeanResult({
        _id: new Types.ObjectId(deliveryId),
        userId: customerId,
        handoffTokenHash: 'abc',
        handoffTokenExpiresAt: new Date(Date.now() + 60_000),
        createdAt: new Date(),
      }) as never,
    );
    jest.spyOn(AuditLog, 'findOne').mockReturnValue(mockLeanResult(null) as never);
    jest.spyOn(Escrow, 'findOne').mockReturnValue(mockLeanResult(null) as never);

    const issuedRes = await handoffService.getHandoffStatus(deliveryId, {
      userId: customerId,
      role: UserRole.USER,
    });
    expect(issuedRes.httpStatus).toBe(StatusCodes.CONFLICT);
    expect(issuedRes.data.state).toBe('issued');
    expect(issuedRes.reason).toContain('not yet been verified');

    jest.spyOn(Delivery, 'findById').mockReturnValue(
      mockLeanResult({
        _id: new Types.ObjectId(deliveryId),
        userId: customerId,
        handoffTokenHash: 'abc',
        handoffTokenExpiresAt: new Date(Date.now() - 10_000),
        createdAt: new Date(Date.now() - 120_000),
      }) as never,
    );

    const expiredRes = await handoffService.getHandoffStatus(deliveryId, {
      userId: customerId,
      role: UserRole.USER,
    });
    expect(expiredRes.httpStatus).toBe(StatusCodes.CONFLICT);
    expect(expiredRes.data.state).toBe('expired');
    expect(expiredRes.reason).toContain('expired');
  });
});
