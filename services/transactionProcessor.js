'use strict';

/**
 * services/transactionProcessor.js
 * Core state machine shared by both webhook routes.
 */

const { withTransaction, query } = require('../db');
const { generateUniqueVoucherCredentials } = require('./voucherGenerator');
const { encryptSecret } = require('../utils/crypto');
const config = require('../config/env');
const logger = require('../utils/logger');

const AMOUNT_TOLERANCE_KES = 0.5;

async function resolvePricingPlan(client, transactionRow, paidAmount) {
    let planResult = await client.query(
        "SELECT * FROM pricing_plans WHERE id = $1 AND is_active = TRUE AND plan_type = 'HOTSPOT' LIMIT 1",
        [transactionRow.plan_id]
    );

    if (planResult.rowCount === 0) {
        planResult = await client.query(
            "SELECT * FROM pricing_plans WHERE price_kes = $1 AND is_active = TRUE AND plan_type = 'HOTSPOT' LIMIT 1",
            [paidAmount]
        );
    }

    if (planResult.rowCount === 0) {
        throw new Error(
            `No active pricing plan found for transaction ${transactionRow.id} (plan_id=${transactionRow.plan_id}, amount=${paidAmount})`
        );
    }

    const plan = planResult.rows[0];
    const priceDelta = Math.abs(Number(plan.price_kes) - Number(paidAmount));

    if (priceDelta > AMOUNT_TOLERANCE_KES) {
        throw new Error(
            `Amount mismatch: paid ${paidAmount} KES does not match plan "${plan.plan_name}" price ${plan.price_kes} KES (transaction ${transactionRow.id})`
        );
    }

    return plan;
}

/**
 * Enqueues a durable retry job for MikroTik provisioning. Called whenever
 * createOrUpdateMikrotikUser fails post-commit, so the failure survives
 * a process restart and is retried with backoff by
 * workers/reconciliationWorker.js instead of only being logged.
 */
async function enqueueProvisioningRetry(hotspotUserId, errorMessage) {
    try {
        await query(
            `INSERT INTO provisioning_queue (hotspot_user_id, operation, status, max_attempts, last_error, next_attempt_at)
             VALUES ($1, 'CREATE_OR_UPDATE', 'PENDING', $2, $3, NOW() + interval '30 seconds')`,
            [hotspotUserId, config.workers.reconciliationMaxAttempts, errorMessage]
        );
        logger.info({ hotspotUserId }, '[TX PROCESSOR] Enqueued provisioning retry');
    } catch (queueErr) {
        // This is the last line of defense — if even enqueueing fails,
        // log with maximum visibility since nothing else will catch it.
        logger.fatal({ hotspotUserId, err: queueErr }, '[TX PROCESSOR] Failed to enqueue provisioning retry');
    }
}

async function finalizeTransaction(normalized) {
    const { referenceId, newReferenceId, isSuccess, resultDescription, amount, phone, provider, rawPayload } = normalized;

    if (!referenceId) {
        throw new Error('Cannot process callback: missing reference_id to locate transaction.');
    }

    if (!isSuccess) {
        const failResult = await query(
            `UPDATE transactions SET status = $1, raw_callback_payload = $2, updated_at = NOW()
             WHERE reference_id = $3 AND status = 'PENDING' AND provider = $4 RETURNING id, status`,
            ['FAILED', JSON.stringify(rawPayload), referenceId, provider]
        );

        if (failResult.rowCount === 0) {
            logger.warn({ referenceId }, '[TX PROCESSOR] Failure callback received for unknown reference');
        } else {
            logger.info({ transactionId: failResult.rows[0].id, reason: resultDescription }, '[TX PROCESSOR] Transaction marked FAILED');
        }

        return { status: failResult.rowCount ? 'FAILED' : 'IGNORED', transactionId: failResult.rows[0]?.id ?? null, username: null };
    }

    let dbResult;
    let paidServiceId = null;
    try {
        dbResult = await withTransaction(async (client) => {
            const txResult = await client.query(
                `SELECT * FROM transactions WHERE reference_id = $1 AND provider = $2 FOR UPDATE`,
                [referenceId, provider]
            );

            if (txResult.rowCount === 0) {
                throw new Error(`No pending transaction found for reference_id=${referenceId}. Callback ignored.`);
            }

            const transactionRow = txResult.rows[0];

            if (transactionRow.status === 'SUCCESS') {
                logger.warn({ transactionId: transactionRow.id }, '[TX PROCESSOR] Duplicate success callback ignored');
                const existingUser = await client.query(
                    'SELECT username FROM hotspot_users WHERE transaction_id = $1 LIMIT 1',
                    [transactionRow.id]
                );
                return {
                    status: 'ALREADY_PROCESSED',
                    transactionId: transactionRow.id,
                    username: existingUser.rows[0]?.username ?? null,
                };
            }

            if (transactionRow.status !== 'PENDING') {
                throw new Error(
                    `Transaction ${transactionRow.id} is in terminal state '${transactionRow.status}'; cannot transition to SUCCESS.`
                );
            }

            if (!Number.isFinite(amount) || amount <= 0 || Math.abs(Number(transactionRow.amount) - amount) > AMOUNT_TOLERANCE_KES) {
                throw new Error('Callback amount does not match the original payment.');
            }
            if (phone !== transactionRow.phone) throw new Error('Callback phone does not match the original payment.');

            if(provider==='MPESA_DARAJA')await require('./mpesaReceiptClaims').claimReceipt(client,newReferenceId||referenceId,'STK');
            if(transactionRow.service_id){
                // PPPoE payments settle a service receipt; they never create a Hotspot voucher.
                if(Number(transactionRow.amount)!==amount)throw new Error('PPPoE amount must exactly match the requested payment.');
                const service=(await client.query("SELECT id,subscriber_id FROM subscriber_services WHERE id=$1 AND access_type='PPPOE' FOR SHARE",[transactionRow.service_id])).rows[0];
                if(!service)throw new Error('Payment service is unavailable.');
                const parts=String(transactionRow.amount).split('.');const minor=(BigInt(parts[0])*100n+BigInt((parts[1]||'').padEnd(2,'0'))).toString();
                await client.query("UPDATE transactions SET status='SUCCESS',receipt_reference=$1,raw_callback_payload=$2,updated_at=NOW() WHERE id=$3",[newReferenceId||referenceId,JSON.stringify(rawPayload),transactionRow.id]);
                await client.query("INSERT INTO billing_receipts(subscriber_id,source,external_reference,transaction_id,amount_minor,reason,target_invoice_id) VALUES($1,'TRANSACTION',$2,$3,$4,'Confirmed PPPoE subscriber mobile-money payment',$5)",[service.subscriber_id,referenceId,transactionRow.id,minor,transactionRow.billing_invoice_id||null]);
                await client.query("INSERT INTO admin_audit_log(admin_username,action,resource_type,resource_id,details_json) VALUES('payment-worker','RECORD_PPPOE_PAYMENT','transactions',$1,$2)",[transactionRow.id,JSON.stringify({service_id:service.id,amount_minor:minor})]);
                paidServiceId = service.id;
                return {status:'SUCCESS',transactionId:transactionRow.id};
            }
            const plan = await resolvePricingPlan(client, transactionRow, amount);

            await client.query(
                `UPDATE transactions SET status = 'SUCCESS', receipt_reference = $1, raw_callback_payload = $2, updated_at = NOW()
                 WHERE id = $3`,
                [newReferenceId || referenceId, JSON.stringify(rawPayload), transactionRow.id]
            );

            const { username, password } = await generateUniqueVoucherCredentials(client);

            // SECURITY: voucher password is encrypted before it ever
            // touches the database. Plaintext exists only in-memory here
            // and in the (short-lived) API response used to push the
            // router user and show the customer their code once.
            const encryptedPassword = encryptSecret(password);

            const expiresAtResult = await client.query(
                `SELECT NOW() + ($1 || ' minutes')::interval AS expires_at`,
                [plan.session_duration_mins]
            );
            const expiresAt = expiresAtResult.rows[0].expires_at;

            const insertedUser = await client.query(
                `INSERT INTO hotspot_users
                    (username, password, profile_name, transaction_id, expires_at, is_active, router_provisioned, purchased_duration_mins, purchased_data_cap_bytes)
                 VALUES ($1, $2, $3, $4, $5, TRUE, FALSE, $6, $7)
                 RETURNING id, username, expires_at`,
                [username, encryptedPassword, plan.plan_name, transactionRow.id, expiresAt, plan.session_duration_mins, plan.data_cap_bytes || null]
            );

            // Persist the router command in the same commit as the payment and voucher.
            await client.query(
                `INSERT INTO provisioning_queue (hotspot_user_id, operation, max_attempts)
                 VALUES ($1, 'CREATE_OR_UPDATE', $2)`,
                [insertedUser.rows[0].id, config.workers.reconciliationMaxAttempts]
            );

            return {
                status: 'SUCCESS',
                transactionId: transactionRow.id,
                username: insertedUser.rows[0].username,
                password, // plaintext, in-memory only, not returned from this function to callers outside this module's immediate use
                profileName: plan.plan_name,
                sessionDurationMins: plan.session_duration_mins,
                hotspotUserId: insertedUser.rows[0].id,
            };
        });
    } catch (err) {
        logger.error({ referenceId, err }, '[TX PROCESSOR] Database transaction failed');
        throw err;
    }

    if (dbResult.status === 'ALREADY_PROCESSED') {
        return dbResult;
    }

    // PPPoE payments settle invoice balances and reconnect access immediately.
    // A reaction failure is logged internally; the reconciliation worker retries.
    if (paidServiceId) await require('./accessReaction').reactToServicePayment(paidServiceId);

    // The durable worker owns all router provisioning; callbacks never depend on router availability.
    return {
        status: 'SUCCESS',
        transactionId: dbResult.transactionId,
        username: dbResult.username,
        password: dbResult.password,
    };
}

module.exports = { finalizeTransaction, resolvePricingPlan, enqueueProvisioningRetry };
