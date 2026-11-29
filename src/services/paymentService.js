import crypto from 'crypto';
import Razorpay from 'razorpay';
import env from '../config/env.js';
import User from '../models/User.js';
import Payment from '../models/Payment.js';
import Subscription from '../models/Subscription.js';
import PaymentWebhookEvent from '../models/PaymentWebhookEvent.js';
import AdminNotification from '../models/AdminNotification.js';
import AdminAuditLog from '../models/AdminAuditLog.js';
import {
  validateCouponForUser,
  reserveFreeCouponUsage,
  releaseFreeCouponUsage,
  recordCouponRedemption,
  CouponError,
} from './couponService.js';

/**
 * Fixed subscription plans definition.
 * Amounts are strictly defined on the server in paise (INR).
 */
export const SUBSCRIPTION_PLANS = {
  premium_1_month: {
    id: 'premium_1_month',
    name: 'Monthly Plan',
    subTitle: '1-Month Exam Sprint',
    amount: 2900, // 2900 paise = ₹29
    priceInRupees: 29,
    durationDays: 30,
    features: [
      'Unlimited access to all subject notes & theory PDFs',
      'AI Academic Study Assistant & instant doubt solver',
      'Handwritten toppers\' notes & assignment solutions',
      'PYQs included 100% free forever',
      'Verified student Premium badge',
    ],
  },
  premium_4_months: {
    id: 'premium_4_months',
    name: 'Semester Plan',
    subTitle: 'Full Semester Coverage',
    amount: 9900, // 9900 paise = ₹99
    priceInRupees: 99,
    durationDays: 120,
    isBestValue: true,
    features: [
      'All Monthly Plan features included',
      'Full 120-Day semester exam protection',
      'Priority AI Study Assistant query processing',
      'Complete question bank & solved sample papers',
      'Early access to upcoming 2.0 academic tools',
    ],
  },
  premium_lifetime: {
    id: 'premium_lifetime',
    name: 'Lifetime Plan',
    subTitle: 'Entire 4-Year B.Tech Degree Access',
    amount: 39900, // 39900 paise = ₹399
    priceInRupees: 399,
    durationDays: 36500, // 100 years lifetime coverage
    isLifetime: true,
    features: [
      'Permanent lifetime access — Zero renewals',
      'All 8 Semesters across all engineering branches',
      'Unlimited high-speed downloads & offline saves',
      'Unrestricted AI Assistant with highest token limit',
      'Exclusive Lifetime Scholar verified badge & VIP support',
    ],
  },
  // Legacy / fallback plan support
  premium_2_months: {
    id: 'premium_2_months',
    name: 'Premium – 2 Months',
    amount: 10000, // 10000 paise = ₹100
    priceInRupees: 100,
    durationDays: 60,
    isLegacy: true,
  },
};

let razorpayInstance = null;

export const getRazorpayInstance = () => {
  if (razorpayInstance) return razorpayInstance;

  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    console.warn('⚠️ Razorpay credentials not configured in environment.');
  }

  razorpayInstance = new Razorpay({
    key_id: env.RAZORPAY_KEY_ID,
    key_secret: env.RAZORPAY_KEY_SECRET,
  });

  return razorpayInstance;
};

/**
 * Creates an authorized Razorpay order for a selected plan (with optional coupon discount),
 * or completes an instant 100%-discounted activation when payable amount is ₹0.
 */
export const createOrder = async (user, planId, couponCode = null) => {
  const plan = SUBSCRIPTION_PLANS[planId];
  if (!plan) {
    throw new CouponError('Invalid subscription plan selected.', 400);
  }

  let originalAmount = plan.amount;
  let discountAmount = 0;
  let finalAmount = plan.amount;
  let appliedCoupon = null;
  let isFree = false;

  if (couponCode && String(couponCode).trim()) {
    const evaluation = await validateCouponForUser({
      code: couponCode,
      plan,
      userId: user._id,
    });
    appliedCoupon = evaluation.coupon;
    originalAmount = evaluation.pricing.originalAmount;
    discountAmount = evaluation.pricing.discountAmount;
    finalAmount = evaluation.pricing.finalAmount;
    isFree = evaluation.pricing.isFree;
  }

  const receipt = `rcpt_${Date.now()}_${user._id.toString().slice(-4)}`;

  // 100% off (or below Razorpay ₹1 minimum): atomically reserve slot and activate immediately
  if (appliedCoupon && isFree) {
    const reserved = await reserveFreeCouponUsage(appliedCoupon, user._id);
    try {
      const freeOrderId = `free_cpn_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      const paymentRecord = await Payment.create({
        userId: user._id,
        userName: user.name,
        userEmail: user.email,
        razorpayOrderId: freeOrderId,
        razorpayPaymentId: `cpn_${reserved.code}`,
        amount: 0,
        originalAmount,
        discountAmount,
        couponId: reserved._id,
        couponCode: reserved.code,
        currency: 'INR',
        plan: planId,
        status: 'captured',
        paymentMethod: 'coupon_100',
        receipt,
        verifiedAt: new Date(),
      });

      await recordCouponRedemption({
        couponId: reserved._id,
        couponCode: reserved.code,
        userId: user._id,
        userName: user.name,
        userEmail: user.email,
        paymentId: paymentRecord._id,
        plan: planId,
        originalAmountPaise: originalAmount,
        discountAmountPaise: discountAmount,
        finalAmountPaise: 0,
        incrementUsedCount: false, // Already atomically incremented by reserveFreeCouponUsage
      });

      const { user: updatedUser, subscription } = await activateOrExtendSubscription(
        user._id,
        planId,
        paymentRecord._id,
        'coupon_free',
        null,
        null,
        `100% coupon redeemed: ${reserved.code}`
      );

      await AdminNotification.create({
        type: 'PAYMENT_SUCCESS',
        title: '100% Coupon Subscription Activated',
        message: `${user.name} (${user.email}) activated ${plan.name} for ₹0 using coupon ${reserved.code} (saved ₹${discountAmount / 100}).`,
        userId: user._id,
        userName: user.name,
        userEmail: user.email,
        paymentId: paymentRecord._id,
        orderId: freeOrderId,
        amount: 0,
      }).catch(() => {});

      return {
        isFreeActivation: true,
        orderId: freeOrderId,
        amount: 0,
        originalAmount,
        discountAmount,
        couponCode: reserved.code,
        currency: 'INR',
        plan,
        paymentId: paymentRecord._id,
        payment: paymentRecord,
        subscription,
        user: updatedUser.toSafeJSON ? updatedUser.toSafeJSON() : updatedUser,
      };
    } catch (err) {
      await releaseFreeCouponUsage(reserved._id);
      throw err;
    }
  }

  const razorpay = getRazorpayInstance();
  const orderOptions = {
    amount: finalAmount,
    currency: 'INR',
    receipt,
    notes: {
      userId: user._id.toString(),
      userEmail: user.email,
      plan: planId,
      ...(appliedCoupon ? { couponCode: appliedCoupon.code, discountAmountPaise: String(discountAmount) } : {}),
    },
  };

  const razorpayOrder = await razorpay.orders.create(orderOptions);

  const paymentRecord = await Payment.create({
    userId: user._id,
    userName: user.name,
    userEmail: user.email,
    razorpayOrderId: razorpayOrder.id,
    amount: finalAmount,
    originalAmount,
    discountAmount,
    couponId: appliedCoupon ? appliedCoupon._id : null,
    couponCode: appliedCoupon ? appliedCoupon.code : null,
    currency: 'INR',
    plan: planId,
    status: 'created',
    receipt,
  });

  return {
    isFreeActivation: false,
    orderId: razorpayOrder.id,
    amount: razorpayOrder.amount,
    originalAmount,
    discountAmount,
    couponCode: appliedCoupon ? appliedCoupon.code : null,
    currency: razorpayOrder.currency,
    keyId: env.RAZORPAY_KEY_ID,
    plan,
    paymentId: paymentRecord._id,
  };
};

/**
 * Atomically activates or extends a user's subscription.
 */
export const activateOrExtendSubscription = async (
  userId,
  planId,
  paymentId = null,
  activatedBy = 'payment',
  adminId = null,
  customDays = null,
  adminReason = ''
) => {
  const user = await User.findById(userId);
  if (!user) throw new Error('User not found.');

  const plan = SUBSCRIPTION_PLANS[planId];
  const durationDays = customDays || (plan ? plan.durationDays : 60);

  const now = new Date();
  let baseDate = now;

  // If user already has an active, unexpired subscription, extend from the current expiry date
  if (user.isPremium && user.premiumExpiryDate && new Date(user.premiumExpiryDate) > now) {
    baseDate = new Date(user.premiumExpiryDate);
  }

  // If lifetime plan, set expiry date 100 years in the future
  const newExpiryDate = (plan?.isLifetime || planId === 'premium_lifetime')
    ? new Date(now.getTime() + 100 * 365.25 * 24 * 60 * 60 * 1000)
    : new Date(baseDate.getTime() + durationDays * 24 * 60 * 60 * 1000);

  const previousState = {
    isPremium: user.isPremium,
    premiumPlan: user.premiumPlan,
    premiumExpiryDate: user.premiumExpiryDate,
    premiumStatus: user.premiumStatus,
  };

  user.isPremium = true;
  user.premiumPlan = planId || 'premium_4_months';
  if (!user.premiumStartDate) user.premiumStartDate = now;
  user.premiumExpiryDate = newExpiryDate;
  user.premiumStatus = 'ACTIVE';

  await user.save();

  const subscriptionRecord = await Subscription.create({
    userId: user._id,
    paymentId,
    plan: planId || 'premium_4_months',
    startDate: now,
    endDate: newExpiryDate,
    status: 'active',
    activatedBy,
    adminId,
    notes: adminReason,
  });

  return { user, subscription: subscriptionRecord, previousState };
};

const RECONCILE_TTL_MS = 15000;
const lastReconcileAttemptByUser = new Map();

const syncUserFieldsInPlace = (targetUser, sourceUser) => {
  if (!targetUser || !sourceUser) return;
  targetUser.isPremium = Boolean(sourceUser.isPremium);
  targetUser.premiumPlan = sourceUser.premiumPlan ?? null;
  targetUser.premiumStartDate = sourceUser.premiumStartDate ?? null;
  targetUser.premiumExpiryDate = sourceUser.premiumExpiryDate ?? null;
  targetUser.premiumStatus = sourceUser.premiumStatus || 'NONE';
};

/**
 * Atomically marks a pending Payment as captured, records coupon redemption if needed,
 * and activates/extends the user's Premium subscription once. Safe against concurrent
 * verify + webhook + reconciliation calls.
 */
export const finalizeCapturedPayment = async (
  payment,
  { razorpayPaymentId = null, razorpaySignature = null, paymentMethod = 'upi', source = 'payment' } = {}
) => {
  const claimedPayment = await Payment.findOneAndUpdate(
    { _id: payment._id, status: { $ne: 'captured' } },
    {
      $set: {
        status: 'captured',
        ...(razorpayPaymentId ? { razorpayPaymentId } : {}),
        ...(razorpaySignature ? { razorpaySignature } : {}),
        paymentMethod: paymentMethod || 'upi',
        verifiedAt: new Date(),
      },
    },
    { new: true }
  );

  const plan = SUBSCRIPTION_PLANS[payment.plan];

  if (!claimedPayment) {
    let latestUser = await User.findById(payment.userId);
    let existingSub = await Subscription.findOne({ paymentId: payment._id }).sort({ createdAt: -1 });
    const now = new Date();
    const isSubActive = Boolean(
      latestUser?.isPremium &&
        (latestUser.premiumPlan === 'premium_lifetime' ||
          (latestUser.premiumExpiryDate && new Date(latestUser.premiumExpiryDate) > now))
    );

    if (!existingSub || !isSubActive) {
      const activated = await activateOrExtendSubscription(
        payment.userId,
        payment.plan,
        payment._id,
        source
      );
      latestUser = activated.user;
      existingSub = activated.subscription;
    }

    return {
      success: true,
      alreadyProcessed: true,
      user: latestUser?.toSafeJSON ? latestUser.toSafeJSON() : latestUser,
      userDoc: latestUser,
      subscription: existingSub,
      payment: await Payment.findById(payment._id),
      plan,
    };
  }

  if (claimedPayment.couponId) {
    await recordCouponRedemption({
      couponId: claimedPayment.couponId,
      couponCode: claimedPayment.couponCode,
      userId: claimedPayment.userId,
      userName: claimedPayment.userName,
      userEmail: claimedPayment.userEmail,
      paymentId: claimedPayment._id,
      plan: claimedPayment.plan,
      originalAmountPaise: claimedPayment.originalAmount ?? plan?.amount ?? claimedPayment.amount,
      discountAmountPaise: claimedPayment.discountAmount || 0,
      finalAmountPaise: claimedPayment.amount,
      incrementUsedCount: true,
    });
  }

  const { user: updatedUser, subscription } = await activateOrExtendSubscription(
    claimedPayment.userId,
    claimedPayment.plan,
    claimedPayment._id,
    source
  );

  const paidRupees = claimedPayment.amount / 100;
  const couponNote = claimedPayment.couponCode
    ? ` using coupon ${claimedPayment.couponCode} (saved ₹${(claimedPayment.discountAmount || 0) / 100})`
    : '';
  const notifTitle =
    source === 'webhook'
      ? 'Webhook: Payment Verified'
      : source === 'reconciliation'
      ? 'Auto-Reconciled Premium Payment'
      : 'New Premium Subscription Purchased';

  await AdminNotification.create({
    type: 'PAYMENT_SUCCESS',
    title: notifTitle,
    message: `${updatedUser?.name || claimedPayment.userName || 'Student'} (${updatedUser?.email || claimedPayment.userEmail}) activated ${plan?.name || claimedPayment.plan} for ₹${paidRupees}${couponNote}.`,
    userId: claimedPayment.userId,
    userName: updatedUser?.name || claimedPayment.userName || '',
    userEmail: updatedUser?.email || claimedPayment.userEmail || '',
    paymentId: claimedPayment._id,
    orderId: claimedPayment.razorpayOrderId,
    amount: paidRupees,
  }).catch(() => {});

  return {
    success: true,
    alreadyProcessed: false,
    user: updatedUser?.toSafeJSON ? updatedUser.toSafeJSON() : updatedUser,
    userDoc: updatedUser,
    subscription,
    payment: claimedPayment,
    plan,
  };
};

/**
 * Self-heals desynced User/Subscription state and checks recent pending Razorpay orders
 * in case mobile UPI / tab closures interrupted frontend /verify before webhook delivery.
 */
export const reconcileUserSubscription = async (user, { force = false } = {}) => {
  if (!user?._id) return false;
  const now = new Date();

  if (
    user.isPremium &&
    (user.premiumPlan === 'premium_lifetime' ||
      (user.premiumExpiryDate && new Date(user.premiumExpiryDate) > now))
  ) {
    return true;
  }

  // 1. Recover from an active non-revoked Subscription row if User doc fell out of sync
  const activeSub = await Subscription.findOne({
    userId: user._id,
    status: 'active',
    endDate: { $gt: now },
  })
    .sort({ endDate: -1 })
    .lean();

  if (activeSub) {
    user.isPremium = true;
    user.premiumPlan = activeSub.plan;
    user.premiumStartDate = user.premiumStartDate || activeSub.startDate || now;
    user.premiumExpiryDate = activeSub.endDate;
    user.premiumStatus = 'ACTIVE';
    await User.findByIdAndUpdate(user._id, {
      $set: {
        isPremium: true,
        premiumPlan: activeSub.plan,
        premiumStartDate: user.premiumStartDate,
        premiumExpiryDate: activeSub.endDate,
        premiumStatus: 'ACTIVE',
      },
    }).catch(() => {});
    return true;
  }

  // 2. Check recent pending ('created') Razorpay orders for captured payments
  if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
    return false;
  }

  const uid = String(user._id);
  const lastCheck = lastReconcileAttemptByUser.get(uid) || 0;
  if (!force && Date.now() - lastCheck < RECONCILE_TTL_MS) {
    return false;
  }
  lastReconcileAttemptByUser.set(uid, Date.now());
  if (lastReconcileAttemptByUser.size > 5000) {
    lastReconcileAttemptByUser.clear();
  }

  const cutoff = new Date(Date.now() - 72 * 60 * 60 * 1000);
  const pendingOrders = await Payment.find({
    userId: user._id,
    status: 'created',
    razorpayOrderId: { $exists: true, $ne: '' },
    createdAt: { $gte: cutoff },
  })
    .sort({ createdAt: -1 })
    .limit(3);

  if (pendingOrders.length === 0) {
    return false;
  }

  const razorpay = getRazorpayInstance();
  for (const pending of pendingOrders) {
    try {
      const orderPayments = await razorpay.orders.fetchPayments(pending.razorpayOrderId);
      const captured = (orderPayments?.items || []).find(
        (item) =>
          (item.status === 'captured' || item.status === 'authorized') &&
          item.amount === pending.amount
      );
      if (captured) {
        const finalized = await finalizeCapturedPayment(pending, {
          razorpayPaymentId: captured.id,
          paymentMethod: captured.method || 'upi',
          source: 'reconciliation',
        });
        syncUserFieldsInPlace(user, finalized.userDoc || finalized.user);
        return Boolean(user.isPremium);
      }
    } catch (err) {
      console.warn(`[ReconcileOrder ${pending.razorpayOrderId}] Check skipped:`, err.message);
    }
  }

  return false;
};

/**
 * Verifies Razorpay payment signature and activates the subscription.
 * Idempotent: safe against repeated or concurrent verify/webhook requests.
 */
export const verifyPayment = async (user, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) => {
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    throw new Error('Missing payment verification details.');
  }

  // 1. Verify HMAC SHA256 Signature
  const hmac = crypto.createHmac('sha256', env.RAZORPAY_KEY_SECRET);
  hmac.update(`${razorpay_order_id}|${razorpay_payment_id}`);
  const generatedSignature = hmac.digest('hex');

  if (generatedSignature !== razorpay_signature) {
    throw new Error('Payment signature verification failed.');
  }

  // 2. Fetch payment details directly from Razorpay API
  const razorpay = getRazorpayInstance();
  const paymentDetails = await razorpay.payments.fetch(razorpay_payment_id);

  if (paymentDetails.order_id !== razorpay_order_id) {
    throw new Error('Order ID mismatch in payment details.');
  }

  if (paymentDetails.status !== 'captured' && paymentDetails.status !== 'authorized') {
    throw new Error(`Payment is not in captured status (current: ${paymentDetails.status}).`);
  }

  // 3. Find Payment record
  const payment = await Payment.findOne({ razorpayOrderId: razorpay_order_id });
  if (!payment) {
    throw new Error('Payment record not found for this order.');
  }

  const plan = SUBSCRIPTION_PLANS[payment.plan];
  if (!plan || paymentDetails.amount !== payment.amount) {
    throw new Error('Payment amount does not match order amount.');
  }

  // 4. Atomically finalize payment + activate subscription + return fresh User
  const finalized = await finalizeCapturedPayment(payment, {
    razorpayPaymentId: razorpay_payment_id,
    razorpaySignature: razorpay_signature,
    paymentMethod: paymentDetails.method || 'upi',
    source: 'payment',
  });
  syncUserFieldsInPlace(user, finalized.userDoc || finalized.user);

  return {
    success: true,
    alreadyProcessed: finalized.alreadyProcessed,
    user: finalized.user,
    subscription: finalized.subscription,
    payment: finalized.payment,
    plan: finalized.plan,
  };
};

/**
 * Handles incoming Razorpay Webhook events.
 */
export const processWebhook = async (rawBodyBuffer, signature, eventHeader) => {
  if (!env.RAZORPAY_WEBHOOK_SECRET) {
    throw new Error('Webhook secret is not configured.');
  }

  // 1. Verify signature
  const expectedSignature = crypto
    .createHmac('sha256', env.RAZORPAY_WEBHOOK_SECRET)
    .update(rawBodyBuffer)
    .digest('hex');

  if (expectedSignature !== signature) {
    throw new Error('Invalid webhook signature.');
  }

  const body = JSON.parse(rawBodyBuffer.toString());
  const eventId = eventHeader || body.event_id || `evt_${Date.now()}_${Math.random()}`;

  // 2. Check for duplicate webhook event (idempotency)
  const existingEvent = await PaymentWebhookEvent.findOne({ eventId });
  if (existingEvent && existingEvent.processed) {
    return { status: 'already_processed', eventId };
  }

  const webhookLog = existingEvent || (await PaymentWebhookEvent.create({
    eventId,
    event: body.event,
    payload: body,
  }));

  try {
    const eventName = body.event;
    const paymentEntity = body.payload?.payment?.entity;
    const orderEntity = body.payload?.order?.entity;

    if (eventName === 'payment.captured' || eventName === 'order.paid') {
      const orderId = paymentEntity?.order_id || orderEntity?.id;
      const paymentId = paymentEntity?.id;

      if (orderId) {
        const payment = await Payment.findOne({ razorpayOrderId: orderId });
        if (payment) {
          await finalizeCapturedPayment(payment, {
            razorpayPaymentId: paymentId,
            paymentMethod: paymentEntity?.method || 'upi',
            source: 'webhook',
          });
        }
      }
    } else if (eventName === 'payment.failed') {
      const orderId = paymentEntity?.order_id;
      if (orderId) {
        const payment = await Payment.findOne({ razorpayOrderId: orderId });
        if (payment && payment.status !== 'captured') {
          payment.status = 'failed';
          payment.errorDetails = paymentEntity?.error_description || 'Payment failed';
          await payment.save();

          await AdminNotification.create({
            type: 'PAYMENT_FAILED',
            title: 'Payment Failed',
            message: `Payment failed for order ${orderId}: ${paymentEntity?.error_description || 'Unknown error'}`,
            userId: payment.userId,
            userName: payment.userName,
            userEmail: payment.userEmail,
            paymentId: payment._id,
            orderId,
            amount: payment.amount / 100,
          }).catch(() => {});
        }
      }
    }

    webhookLog.processed = true;
    webhookLog.processedAt = new Date();
    await webhookLog.save();

    return { status: 'success', event: body.event };
  } catch (err) {
    webhookLog.error = err.message;
    await webhookLog.save();
    throw err;
  }
};
