import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyMigrations, createDb, type DB } from '$lib/server/db/client';
import {
	DEFAULT_GROUP_SETTINGS,
	groups,
	memberships,
	movieNights,
	suggestions
} from '$lib/server/db/schema';
import { addMember, createGroup, listGroupsFor } from '$lib/server/groups';
import { drawForNight, markWatched, scheduleNight } from '$lib/server/nights';
import { saveRating } from '$lib/server/ratings';
import { addSuggestion, type PoolEntry } from '$lib/server/suggestions';
import { createUser } from '$lib/server/users';

let db: DB;
let ada: string;
let grace: string;
let groupId: string;

vi.mock('$lib/server/db', () => ({
	get db() {
		return db;
	}
}));

const { load, actions } = await import('./+page.server');

type Data = Exclude<Awaited<ReturnType<typeof load>>, void>;

async function poolFor(userId: string): Promise<Data> {
	return (await load({
		params: { groupId },
		locals: { user: { id: userId, displayName: 'x', isAdmin: false }, locale: 'en' }
	} as never)) as Data;
}

beforeEach(() => {
	db = createDb(':memory:').db;
	applyMigrations(db);
	ada = createUser(db, { username: 'ada', displayName: 'Ada', passwordHash: 'x' }).id;
	grace = createUser(db, { username: 'grace', displayName: 'Grace', passwordHash: 'x' }).id;
	groupId = createGroup(db, { name: 'Filmnacht', ownerId: ada });
	addMember(db, grace, groupId);
	for (const title of ['Dune', 'Arrival']) {
		addSuggestion(db, {
			groupId,
			userId: grace,
			movie: { title },
			settings: DEFAULT_GROUP_SETTINGS
		});
	}
	const night = scheduleNight(db, {
		groupId,
		userId: ada,
		scheduledAt: new Date(Date.now() + 86_400_000),
		location: null
	});
	drawForNight(db, night, ada);
});

describe('the pool and a surprise draw', () => {
	it('lists the drawn film apart from the pool when the group reveals immediately', async () => {
		const data = await poolFor(ada);
		expect(data.pool).toHaveLength(1);
		expect(data.pool.every((e: PoolEntry) => e.status === 'open')).toBe(true);
		expect(data.drawn).toHaveLength(1);
		expect(data.drawn[0].status).toBe('drawn');
	});

	describe('kept a surprise', () => {
		// Anything that differs between the drawn film and the others gives it away.
		const withdraw = (userId: string, suggestionId: string) => {
			const body = new FormData();
			body.set('suggestionId', suggestionId);
			return actions.withdraw({
				params: { groupId },
				locals: { user: { id: userId, displayName: 'x', isAdmin: false }, locale: 'en' },
				request: new Request('http://localhost', { method: 'POST', body })
			} as never);
		};
		const startNight = () =>
			db
				.update(movieNights)
				.set({ scheduledAt: new Date(Date.now() - 60_000) })
				.run();

		beforeEach(() => {
			db.update(groups)
				.set({ settings: { ...DEFAULT_GROUP_SETTINGS, resultVisible: 'on_night' } })
				.where(eq(groups.id, groupId))
				.run();
		});

		it('keeps the drawn film in the pool, looking like every other film', async () => {
			for (const viewer of [ada, grace]) {
				const data = await poolFor(viewer);
				expect(data.pool.map((e: PoolEntry & { isNew: boolean }) => e.title)).toEqual([
					'Arrival',
					'Dune'
				]);
				expect(data.drawn).toHaveLength(0);
				const [a, b] = data.pool.map((e: PoolEntry & { isNew: boolean }) => ({
					...e,
					suggestionId: '',
					title: ''
				}));
				expect(a).toEqual(b);
			}
		});

		it('still marks the drawn film as new', async () => {
			db.update(memberships)
				.set({ joinedAt: new Date(Date.now() - 3_600_000) })
				.run();
			expect((await poolFor(ada)).pool.map((e: PoolEntry & { isNew: boolean }) => e.isNew)).toEqual(
				[true, true]
			);
		});

		it('still counts it towards what its suggester has used', async () => {
			expect((await poolFor(grace)).used).toBe(2);
		});

		it('gives the same answer when withdrawing any film', async () => {
			const data = await poolFor(grace);
			expect(data.withdrawPaused).toBe(true);
			for (const entry of data.pool) {
				expect(await withdraw(grace, entry.suggestionId)).toMatchObject({
					status: 400,
					data: { error: 'pool.error.withdraw_paused' }
				});
			}
			expect((await poolFor(grace)).pool).toHaveLength(2);
		});

		it('reveals the film and allows withdrawing again once the night starts', async () => {
			startNight();
			const data = await poolFor(grace);
			expect(data.drawn).toHaveLength(1);
			expect(data.used).toBe(1);
			expect(data.withdrawPaused).toBe(false);
			expect(await withdraw(grace, data.pool[0].suggestionId)).toEqual({ withdrawn: true });
		});
	});

	it('never pauses withdrawing when the group reveals immediately', async () => {
		expect((await poolFor(grace)).withdrawPaused).toBe(false);
	});
});

describe('new films', () => {
	beforeEach(() => {
		// The beforeEach above adds the films in the same second as the joins.
		// Move the joins back so those films count as new.
		db.update(memberships)
			.set({ joinedAt: new Date(Date.now() - 3_600_000) })
			.run();
	});

	it("badges other members' open films once, never a drawn one", async () => {
		const first = await poolFor(ada);
		const isNew = (e: PoolEntry & { isNew: boolean }) => e.isNew;
		expect(first.pool.filter(isNew)).toHaveLength(1);
		expect(first.pool.find(isNew)?.status).toBe('open');
		expect(first.newCounts.pool).toBe(0);
		expect((await poolFor(ada)).pool.filter(isNew)).toHaveLength(0);
	});

	it('refuses a non-member before marking anything as seen', async () => {
		const lin = createUser(db, { username: 'lin', displayName: 'Lin', passwordHash: 'x' }).id;
		await expect(poolFor(lin)).rejects.toMatchObject({ status: 404 });
	});
});

describe('the next night card', () => {
	it('names the drawn film when the group reveals immediately', async () => {
		const next = (await poolFor(grace)).next;
		expect(next?.status).toBe('drawn');
		expect(['Dune', 'Arrival']).toContain(next?.film?.title);
	});

	it('keeps a surprise film out of the page data, not just off the screen', async () => {
		db.update(groups)
			.set({ settings: { ...DEFAULT_GROUP_SETTINGS, resultVisible: 'on_night' } })
			.where(eq(groups.id, groupId))
			.run();
		const next = (await poolFor(grace)).next;
		expect(next?.filmHidden).toBe(true);
		expect(JSON.stringify(next)).not.toMatch(/Dune|Arrival/);
	});
});

describe('the label on a drawn film', () => {
	const drawnEntry = async () => (await poolFor(grace)).drawn[0];

	it('says when it is on, while its night is still to come', async () => {
		const entry = await drawnEntry();
		expect(entry.night?.watched).toBe(false);
		expect(entry.drawnFor).toBeTruthy();
	});

	it('says watched only once its night is marked watched', async () => {
		const night = db
			.select({ id: movieNights.id })
			.from(movieNights)
			.where(eq(movieNights.groupId, groupId))
			.get()!;
		markWatched(db, night.id, ada);
		const entry = await drawnEntry();
		expect(entry.night?.watched).toBe(true);
		expect(entry.drawnFor).toBeNull();
		expect(entry.watchedOn).toBeTruthy();
	});
});

// Upcoming first: that film is next. Then the history, latest night first.
describe('the drawn films', () => {
	it('lists the upcoming one first, then watched ones newest first', async () => {
		const DAY = 86_400_000;
		for (const [title, daysAgo] of [
			['Heat', 20],
			['Alien', 5]
		] as const) {
			const added = addSuggestion(db, {
				groupId,
				userId: ada,
				movie: { title },
				settings: DEFAULT_GROUP_SETTINGS
			});
			const suggestionId = (added as { suggestionId: string }).suggestionId;
			const night = scheduleNight(db, {
				groupId,
				userId: ada,
				scheduledAt: new Date(Date.now() - daysAgo * DAY),
				location: null
			});
			// A night in the past, drawn by hand: drawForNight only draws ahead.
			db.update(movieNights)
				.set({ suggestionId, status: 'drawn' })
				.where(eq(movieNights.id, night))
				.run();
			db.update(suggestions).set({ status: 'drawn' }).where(eq(suggestions.id, suggestionId)).run();
			markWatched(db, night, ada);
		}
		const titles = (await poolFor(ada)).drawn.map((e: PoolEntry) => e.title);
		expect(titles.slice(1)).toEqual(['Alien', 'Heat']);
		expect(['Dune', 'Arrival']).toContain(titles[0]);
	});
});

describe('the rating card', () => {
	beforeEach(() => {
		db.update(movieNights)
			.set({ scheduledAt: new Date(Date.now() - 5 * 3_600_000) })
			.where(eq(movieNights.groupId, groupId))
			.run();
	});

	it('asks a member who has not rated, and goes away once they have', async () => {
		const first = (await poolFor(grace)).toRate;
		expect(first).toHaveLength(1);
		expect(['Dune', 'Arrival']).toContain(first[0].title);
		expect(first[0].closes).toBeTruthy();
		saveRating(db, {
			nightId: first[0].id,
			userId: grace,
			scoreX2: 14,
			comment: null,
			now: new Date()
		});
		expect((await poolFor(grace)).toRate).toEqual([]);
	});
});

describe('leaving the group', () => {
	async function leave(userId: string, fields: Record<string, string>) {
		try {
			return await actions.leave({
				params: { groupId },
				locals: { user: { id: userId, displayName: 'x', isAdmin: false }, locale: 'en' },
				request: new Request('http://localhost/x', {
					method: 'POST',
					body: new URLSearchParams(fields)
				})
			} as never);
		} catch (e) {
			return e as { status: number; location?: string };
		}
	}

	it('lets a member leave, and keeps their films in the pool', async () => {
		const before = (await poolFor(ada)).pool.length;
		expect(await leave(grace, { confirm: 'on' })).toMatchObject({
			status: 303,
			location: '/groups'
		});
		expect(listGroupsFor(db, grace)).toEqual([]);
		expect((await poolFor(ada)).pool.length).toBe(before);
	});

	it('asks for the second click before leaving', async () => {
		expect(await leave(grace, {})).toMatchObject({ status: 400, data: { confirm: 'leave' } });
		expect(listGroupsFor(db, grace)).toHaveLength(1);
	});

	it('never lets the owner leave', async () => {
		expect(await leave(ada, { confirm: 'on' })).toMatchObject({
			status: 400,
			data: { error: 'groups.error.owner_leave' }
		});
		expect(listGroupsFor(db, ada)).toHaveLength(1);
	});
});
