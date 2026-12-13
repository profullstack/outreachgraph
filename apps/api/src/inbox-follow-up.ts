import { z } from 'zod';
import { now, queryAll, queryOne, type Client } from '@outreachgraph/db';
import { ApiError, type RequestActor } from './context';

export const followUpBody = z.object({
  ownerUserId: z.string().min(1).max(100).nullable(),
  dueDate: z.iso.date().nullable(),
  nextAction: z.string().trim().min(1).max(300).nullable(),
  revision: z.number().int().nonnegative(),
});

export interface FollowUpRow {
  owner_user_id: string | null;
  owner_name: string | null;
  due_date: string | null;
  next_action: string | null;
  revision: number;
}

export const followUpColumns = `inbox_owner.id AS owner_user_id,
  COALESCE(NULLIF(inbox_owner.name, ''), inbox_owner.email) AS owner_name,
  f.due_date, f.next_action, COALESCE(f.revision, 0) AS revision`;

// A removed teammate ceases to be an eligible owner immediately, even if a
// follow-up row still references the account. The deadline belongs to the thread.
export const followUpOwnerJoin = `LEFT JOIN users inbox_owner ON inbox_owner.id = f.owner_user_id
  AND inbox_owner.status = 'active'
  AND EXISTS (
    SELECT 1 FROM organization_members m
     WHERE m.organization_id = w.organization_id AND m.user_id = inbox_owner.id
       AND m.role IN ('owner', 'admin', 'member')
  )`;

export function followUpView(row: FollowUpRow | undefined, today: string, suppressed = false) {
  return {
    ownerUserId: row?.owner_user_id ?? null,
    ownerName: row?.owner_name ?? null,
    dueDate: row?.due_date ?? null,
    nextAction: row?.next_action ?? null,
    revision: Number(row?.revision ?? 0),
    overdue: !suppressed && Boolean(row?.due_date && row.due_date < today),
  };
}

export async function loadFollowUp(db: Client, workspaceId: string, personId: string) {
  return queryOne<FollowUpRow>(
    db,
    `SELECT ${followUpColumns}
       FROM inbox_follow_ups f JOIN workspaces w ON w.id = f.workspace_id
       ${followUpOwnerJoin}
      WHERE f.workspace_id = ? AND f.person_id = ?`,
    [workspaceId, personId],
  );
}

export async function inboxOwners(db: Client, workspaceId: string) {
  return queryAll<{ userId: string; name: string }>(
    db,
    `SELECT u.id AS "userId", COALESCE(NULLIF(u.name, ''), u.email) AS name
       FROM workspaces w JOIN organization_members m ON m.organization_id = w.organization_id
       JOIN users u ON u.id = m.user_id
      WHERE w.id = ? AND u.status = 'active' AND m.role IN ('owner', 'admin', 'member')
      ORDER BY LOWER(COALESCE(NULLIF(u.name, ''), u.email)), u.id`,
    [workspaceId],
  );
}

export async function saveFollowUp(
  db: Client,
  actor: RequestActor,
  personId: string,
  input: z.infer<typeof followUpBody>,
) {
  if (input.ownerUserId) {
    const owners = await inboxOwners(db, actor.workspaceId);
    if (!owners.some((owner) => owner.userId === input.ownerUserId)) {
      throw ApiError.badRequest('Choose an active teammate who can reply.');
    }
  }

  // The expected revision protects a teammate's edits from a stale tab. A
  // blank follow-up keeps its revision so a late request cannot recreate it.
  const result = await db.execute({
    sql: `INSERT INTO inbox_follow_ups (workspace_id, person_id, owner_user_id, due_date,
            next_action, revision)
          SELECT w.id, ?, ?, ?, ?, 1 FROM workspaces w
           WHERE w.id = ? AND w.organization_id = ?
             AND EXISTS (
               SELECT 1 FROM interactions i JOIN people p ON p.id = i.person_id
                WHERE i.workspace_id = w.id AND p.id = ? AND p.status != 'deleted'
                  AND i.state != 'clicked'
             )
             AND (? = 0 OR EXISTS (
               SELECT 1 FROM inbox_follow_ups existing
                WHERE existing.workspace_id = w.id AND existing.person_id = ?
             ))
             AND (COALESCE(?, '') = '' OR EXISTS (
               SELECT 1 FROM organization_members m JOIN users u ON u.id = m.user_id
                WHERE m.organization_id = w.organization_id AND m.user_id = ?
                  AND m.role IN ('owner', 'admin', 'member') AND u.status = 'active'
             ))
          ON CONFLICT (workspace_id, person_id) DO UPDATE SET
            owner_user_id = excluded.owner_user_id, due_date = excluded.due_date,
            next_action = excluded.next_action, revision = inbox_follow_ups.revision + 1
          WHERE inbox_follow_ups.revision = ?`,
    args: [
      personId,
      input.ownerUserId,
      input.dueDate,
      input.nextAction,
      actor.workspaceId,
      actor.organizationId,
      personId,
      input.revision,
      personId,
      input.ownerUserId,
      input.ownerUserId,
      input.revision,
    ],
  });
  if (result.rowsAffected === 0) {
    throw ApiError.conflict('This follow-up changed. Reload the conversation and try again.');
  }
  return followUpView(await loadFollowUp(db, actor.workspaceId, personId), now().slice(0, 10));
}
