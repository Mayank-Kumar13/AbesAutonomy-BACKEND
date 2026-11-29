import test from 'node:test';
import assert from 'node:assert';
import mongoose from 'mongoose';
import { validateUserSubscription } from '../middleware/accessControl.js';

test('Subscription Self-Healing Validation', async (suite) => {
  await suite.test('restores isPremium=true when premiumStatus is ACTIVE with valid future expiry', async () => {
    let saved = false;
    const desyncedUser = {
      _id: new mongoose.Types.ObjectId(),
      isPremium: false,
      premiumPlan: 'premium_4_months',
      premiumStatus: 'ACTIVE',
      premiumExpiryDate: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      save: async () => {
        saved = true;
      },
    };

    const isActive = await validateUserSubscription(desyncedUser);
    assert.strictEqual(isActive, true);
    assert.strictEqual(desyncedUser.isPremium, true);
    assert.strictEqual(saved, true);
  });

  await suite.test('restores isPremium=true for lifetime user even if isPremium flag lagged false', async () => {
    const lifetimeUser = {
      _id: new mongoose.Types.ObjectId(),
      isPremium: false,
      premiumPlan: 'premium_lifetime',
      premiumStatus: 'ACTIVE',
      save: async () => {},
    };

    const isActive = await validateUserSubscription(lifetimeUser);
    assert.strictEqual(isActive, true);
    assert.strictEqual(lifetimeUser.isPremium, true);
  });

  await suite.test('does not unlock EXPIRED or revoked users even with past dates', async () => {
    const expiredUser = {
      _id: new mongoose.Types.ObjectId(),
      isPremium: false,
      premiumPlan: 'premium_1_month',
      premiumStatus: 'EXPIRED',
      premiumExpiryDate: new Date(Date.now() + 5 * 24 * 60 * 60 * 1000),
      save: async () => {},
    };

    const isActive = await validateUserSubscription(expiredUser);
    assert.strictEqual(isActive, false);
    assert.strictEqual(expiredUser.isPremium, false);
  });
});
