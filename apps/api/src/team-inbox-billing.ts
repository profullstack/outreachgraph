import { now, queryOne, withTransaction, type Client } from '@outreachgraph/db';
import { newId } from '@outreachgraph/domain';
import type { CoinPayClient, ReadWebhook } from '@outreachgraph/payments';
import { planFor } from '@outreachgraph/pipeline';
import { ApiError, type RequestActor } from './context';

const PRICE_USD = 99;
const DAYS = 31;
const DAY_MS = 86_400_000;
const CHECKOUT_MINUTES = 60;

export async function teamInboxAccess(db: Client, workspaceId: string) {
  const [plan, purchase] = await Promise.all([
    planFor(db, workspaceId),
    queryOne<{ paid_until: string | null }>(
      db,
      'SELECT MAX(paid_until) AS paid_until FROM team_inbox_purchases WHERE workspace_id = ?',
      [workspaceId],
    ),
  ]);
  const included = plan.id === 'team' || plan.id === 'admin';
  const paidUntil = purchase?.paid_until ?? null;
  return { included, paidUntil, active: included || Boolean(paidUntil && paidUntil > now()) };
}

export function canBuyTeamInbox(actor: RequestActor) {
  return actor.credential !== 'service' && (actor.role === 'owner' || actor.role === 'admin');
}

export async function teamInboxBilling(
  db: Client,
  actor: RequestActor,
  canAcceptPayment: boolean,
  returnedPurchase?: string,
) {
  const access = await teamInboxAccess(db, actor.workspaceId);
  const purchase = returnedPurchase
    ? await queryOne<{ paid_until: string | null; checkout_expires_at: string }>(
        db,
        `SELECT paid_until, checkout_expires_at FROM team_inbox_purchases
          WHERE id = ? AND workspace_id = ?`,
        [returnedPurchase, actor.workspaceId],
      )
    : undefined;
  return {
    ...access,
    priceUsd: PRICE_USD,
    days: DAYS,
    canPurchase: !access.included && canAcceptPayment && canBuyTeamInbox(actor),
    returnStatus: purchase
      ? purchase.paid_until
        ? ('confirmed' as const)
        : purchase.checkout_expires_at > now()
          ? ('pending' as const)
          : ('expired' as const)
      : null,
  };
}

export async function startTeamInboxCheckout(
  db: Client,
  coinpay: CoinPayClient,
  actor: RequestActor,
  appUrl: string,
) {
  if (!canBuyTeamInbox(actor)) throw ApiError.forbidden('Only an owner or admin can buy access.');
  if ((await teamInboxAccess(db, actor.workspaceId)).included) {
    throw ApiError.conflict('Team Inbox is already included in your plan.');
  }
  const buyer = await queryOne<{ email: string }>(db, 'SELECT email FROM users WHERE id = ?', [
    actor.userId,
  ]);
  if (!buyer?.email) throw ApiError.badRequest('Your account needs an email for the receipt.');

  // Reserve one checkout per workspace before opening a provider session.
  // Locking the workspace row serializes reserve/confirm on both engines.
  const checkout = await withTransaction(db, async (tx) => {
    await tx.execute({
      sql: 'UPDATE workspaces SET updated_at = updated_at WHERE id = ?',
      args: [actor.workspaceId],
    });
    const stamp = now();
    const open = await tx.execute({
      sql: `SELECT payment_url FROM team_inbox_purchases
             WHERE workspace_id = ? AND checkout_expires_at > ? AND paid_until IS NULL
             ORDER BY created_at DESC LIMIT 1`,
      args: [actor.workspaceId, stamp],
    });
    if (open.rows[0]) {
      const url = open.rows[0].payment_url;
      if (typeof url === 'string') return { url };
      throw ApiError.conflict('Checkout is opening. Try again shortly.');
    }

    const id = newId('creditPurchase');
    await tx.execute({
      sql: `INSERT INTO team_inbox_purchases (id, workspace_id, checkout_expires_at, created_at)
            VALUES (?, ?, ?, ?)`,
      args: [id, actor.workspaceId, new Date(Date.parse(stamp) + 120_000).toISOString(), stamp],
    });
    return { id };
  });
  if ('url' in checkout) return { paymentUrl: checkout.url };

  const { id } = checkout;
  try {
    const session = await coinpay.createCheckoutSession({
      amountUsd: PRICE_USD,
      description: `OutreachGraph Team Inbox (${DAYS} days)`,
      customerEmail: buyer.email,
      accountId: actor.userId,
      metadata: { team_inbox_purchase_id: id },
      successUrl: `${appUrl}/billing?teamInboxPurchase=${id}#team-inbox`,
      cancelUrl: `${appUrl}/billing#team-inbox`,
      expiresInMinutes: CHECKOUT_MINUTES,
    });
    const expiresAt = session.expiresAt ? Date.parse(session.expiresAt) : NaN;
    const stored = await db.execute({
      sql: `UPDATE team_inbox_purchases SET payment_id = ?, payment_url = ?, checkout_expires_at = ?
             WHERE id = ? AND checkout_expires_at > ?`,
      args: [
        session.sessionId,
        session.url,
        new Date(
          Number.isFinite(expiresAt) ? expiresAt : Date.now() + CHECKOUT_MINUTES * 60_000,
        ).toISOString(),
        id,
        now(),
      ],
    });
    if (!stored.rowsAffected) throw ApiError.conflict('Checkout took too long. Try again.');
    return { paymentUrl: session.url };
  } catch (error) {
    await db.execute({
      sql: 'DELETE FROM team_inbox_purchases WHERE id = ? AND payment_id IS NULL',
      args: [id],
    });
    throw error;
  }
}

/** Called only after the shared CoinPay callback authenticates the event. */
export async function applyTeamInboxPayment(db: Client, event: ReadWebhook) {
  for (const ref of event.refs) {
    const purchase = await queryOne<{ id: string; workspace_id: string }>(
      db,
      'SELECT id, workspace_id FROM team_inbox_purchases WHERE payment_id = ?',
      [ref],
    );
    if (!purchase) continue;
    if (!event.paid)
      return { handled: true, credited: false, detail: 'awaiting Team Inbox payment' };

    const activated = await withTransaction(db, async (tx) => {
      await tx.execute({
        sql: 'UPDATE workspaces SET updated_at = updated_at WHERE id = ?',
        args: [purchase.workspace_id],
      });
      const current = await tx.execute({
        sql: 'SELECT MAX(paid_until) AS paid_until FROM team_inbox_purchases WHERE workspace_id = ?',
        args: [purchase.workspace_id],
      });
      const paidUntil = current.rows[0]?.paid_until;
      const stamp = now();
      const start = typeof paidUntil === 'string' && paidUntil > stamp ? paidUntil : stamp;
      const result = await tx.execute({
        sql: 'UPDATE team_inbox_purchases SET paid_until = ? WHERE id = ? AND paid_until IS NULL',
        args: [new Date(Date.parse(start) + DAYS * DAY_MS).toISOString(), purchase.id],
      });
      return result.rowsAffected === 1;
    });
    return {
      handled: true,
      credited: false,
      detail: activated ? 'Team Inbox access extended' : 'Team Inbox payment already applied',
    };
  }
  return null;
}
