/**
 * People are one table shared by every workspace. Knowing somebody's id must not be enough to
 * read, change or erase them: the caller's own workspace has to hold the person.
 */

import { afterEach, describe, expect, test } from 'bun:test';
import { queryOne } from '@outreachgraph/db';
import { createApp } from './app';
import type { RequestActor } from './context';
import { workspaceHoldsPerson } from './repository';
import { seedDatabase, SEED, type SeededDatabase } from './test-seed';

const OWNER: RequestActor = {
  userId: SEED.userId,
  workspaceId: SEED.workspaceId,
  organizationId: SEED.organizationId,
  role: 'owner',
};
const STRANGER: RequestActor = { ...OWNER, workspaceId: 'wsp_stranger' };

let active: SeededDatabase | undefined;
afterEach(() => {
  active?.cleanup();
  active = undefined;
});

async function harness(label: string) {
  const seeded = await seedDatabase(label);
  active = seeded;
  const as = (actor: RequestActor) => {
    const app = createApp({ db: seeded.db, authenticate: async () => actor });
    return (method: string, path: string, body?: unknown) =>
      app.request(`/api/v1/people/${SEED.personId}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
  };
  return { db: seeded.db, owner: as(OWNER), stranger: as(STRANGER) };
}

const ROUTES: [string, string, unknown?][] = [
  ['GET', ''],
  ['GET', '/identities'],
  ['GET', '/email-candidates'],
  ['GET', '/site-audit'],
  ['POST', '/site-audit'],
  ['POST', '/replied', { body: 'hello' }],
  ['POST', '/email-candidates/confirm', { address: 'jane@acme.com' }],
  ['POST', '/email-candidates/reject', { address: 'jane@acme.com' }],
  ['DELETE', ''],
];

describe('a person another workspace holds', () => {
  test('is not found on any route, and nothing about them changes', async () => {
    const { db, stranger, owner } = await harness('person-tenancy');
    for (const [method, path, body] of ROUTES) {
      expect(`${method} ${path} ${(await stranger(method, path, body)).status}`).toBe(
        `${method} ${path} 404`,
      );
    }
    const person = await queryOne<{ status: string; display_name: string }>(
      db,
      'SELECT status, display_name FROM people WHERE id = ?',
      [SEED.personId],
    );
    expect(person).toEqual({ status: 'active', display_name: 'Jane Smith' });
    const heard = await queryOne<{ n: number }>(
      db,
      "SELECT COUNT(*) AS n FROM interactions WHERE workspace_id = 'wsp_stranger'",
      [],
    );
    expect(Number(heard?.n)).toBe(0);
    expect((await owner('GET', '')).status).toBe(200);
  });

  test('an imported lead in no campaign yet still belongs to the workspace that imported it', async () => {
    const { db, owner } = await harness('person-tenancy-import');
    await db.execute({
      sql: 'DELETE FROM recommendations WHERE person_id = ?',
      args: [SEED.personId],
    });
    await db.execute({
      sql: 'DELETE FROM campaign_people WHERE person_id = ?',
      args: [SEED.personId],
    });
    await db.execute({
      sql: 'DELETE FROM interactions WHERE person_id = ?',
      args: [SEED.personId],
    });
    expect(await workspaceHoldsPerson(db, SEED.personId, SEED.workspaceId)).toBe(false);
    expect((await owner('GET', '')).status).toBe(404);
    await db.execute({
      sql: 'INSERT INTO lead_screens (person_id, workspace_id, screened_at) VALUES (?, ?, ?)',
      args: [SEED.personId, SEED.workspaceId, new Date().toISOString()],
    });
    expect((await owner('GET', '')).status).toBe(200);
  });
});
