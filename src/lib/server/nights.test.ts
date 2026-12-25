import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { applyMigrations, createDb, type DB } from '$lib/server/db/client';
import { DEFAULT_GROUP_SETTINGS, groups, movieNights } from '$lib/server/db/schema';
import { addMember, createGroup, leaveGroup } from '$lib/server/groups';
import { addSuggestion, listPool } from '$lib/server/suggestions';
import { createUser } from '$lib/server/users';
import type { DrawLogEntry } from './draw';
import { reassignToFormerMember } from './members';
import {
	LOCATION_MAX,
	candidatesFor,
	isResultVisible,
	unrevealedDrawnIds,
	cancelNight,
	drawForNight,
	drawNight,
	listNights,
	markWatched,
	nightDetail,
	redraw,
	respond,
	scheduleNight
} from './nights';

let db: DB;
let ada: string;
let grace: string;
let groupId: string;
const LATER = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

beforeEach(() => {
	db = createDb(':memory:').db;
	applyMigrations(db);
	ada = createUser(db, {
		username: 'ada',
		displayName: 'Ada',
		passwordHash: 'scrypt$placeholder$placeholder'
	}).id;
	grace = createUser(db, {
		username: 'grace',
		displayName: 'Grace',
		passwordHash: 'scrypt$placeholder$placeholder'
	}).id;
	groupId = createGroup(db, { name: 'Filmnacht', ownerId: ada });
	addMember(db, grace, groupId);
});

describe('scheduleNight', () => {
	it('schedules a night the group can see', () => {
		const id = scheduleNight(db, {
			groupId,
			userId: ada,
			scheduledAt: LATER,
			location: "Ada's flat"
		});
		const nights = listNights(db, groupId);
		expect(nights).toHaveLength(1);
		expect(nights[0].id).toBe(id);
		expect(nights[0].status).toBe('scheduled');
		expect(nights[0].location).toBe("Ada's flat");
	});

	it('lets any member schedule, and makes them its organizer', () => {
		const id = scheduleNight(db, { groupId, userId: grace, scheduledAt: LATER, location: null });
		expect(nightDetail(db, id, ada)).toMatchObject({ organizerId: grace, organizerName: 'Grace' });
	});

	it('refuses somebody who is not in the group at all', () => {
		const mallory = createUser(db, {
			username: 'mallory',
			displayName: 'Mallory',
			passwordHash: 'scrypt$placeholder$placeholder'
		}).id;
		expect(() =>
			scheduleNight(db, { groupId, userId: mallory, scheduledAt: LATER, location: null })
		).toThrow();
	});

	it('stores the moment in UTC', () => {
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		const night = nightDetail(db, id, ada);
		// Round-trips to the same instant. The display timezone is a render-time
		// concern; the column is UTC.
		expect(night?.scheduledAt.getTime()).toBe(Math.floor(LATER.getTime() / 1000) * 1000);
	});
});

describe('respond', () => {
	it('records a response and counts it', () => {
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		respond(db, id, grace, 'yes');
		expect(listNights(db, groupId)[0].yes).toBe(1);
		expect(nightDetail(db, id, grace)?.myResponse).toBe('yes');
	});

	it('replaces an earlier response instead of adding a second', () => {
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		respond(db, id, grace, 'yes');
		respond(db, id, grace, 'no');
		const nights = listNights(db, groupId);
		expect(nights[0].yes).toBe(0);
		expect(nights[0].no).toBe(1);
		expect(nightDetail(db, id, grace)?.responses).toHaveLength(1);
	});

	it('refuses a response from outside the group', () => {
		const mallory = createUser(db, {
			username: 'mallory',
			displayName: 'Mallory',
			passwordHash: 'scrypt$placeholder$placeholder'
		}).id;
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		expect(() => respond(db, id, mallory, 'yes')).toThrow();
	});
});

describe('nightDetail', () => {
	it('returns nothing for a viewer outside the group', () => {
		const mallory = createUser(db, {
			username: 'mallory',
			displayName: 'Mallory',
			passwordHash: 'scrypt$placeholder$placeholder'
		}).id;
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		expect(nightDetail(db, id, mallory)).toBeNull();
	});

	it('returns nothing for a night that does not exist', () => {
		// A real night must exist in the table so a WHERE clause that forgot to
		// filter by id (and so returned the first row) would be caught here.
		scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		expect(nightDetail(db, 'no-such-night', ada)).toBeNull();
	});
});

describe('input bounds', () => {
	it('refuses a location past the limit', () => {
		expect(() =>
			scheduleNight(db, {
				groupId,
				userId: ada,
				scheduledAt: LATER,
				location: 'x'.repeat(LOCATION_MAX + 1)
			})
		).toThrow();
	});
});

describe('drawForNight', () => {
	function openFilm(userId: string, title: string) {
		return addSuggestion(db, {
			groupId,
			userId,
			movie: { title },
			settings: DEFAULT_GROUP_SETTINGS
		});
	}

	it('draws the only suggestion and says it did not roll dice', () => {
		openFilm(ada, 'Dune');
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		const result = drawForNight(db, id, ada);
		expect(result).toMatchObject({ ok: true, title: 'Dune', onlyCandidate: true });
	});

	it('closes the pool for that night and marks the suggestion drawn', () => {
		openFilm(ada, 'Dune');
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		expect(nightDetail(db, id, ada)?.status).toBe('drawn');
		expect(listPool(db, groupId, ada).find((e) => e.title === 'Dune')?.status).toBe('drawn');
	});

	it('refuses when nobody has suggested anything', () => {
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		expect(drawForNight(db, id, ada)).toEqual({ ok: false, reason: 'no_candidates' });
	});

	it('refuses a member who neither organized the night nor owns the group', () => {
		openFilm(ada, 'Dune');
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		expect(() => drawForNight(db, id, grace)).toThrow();
	});

	it('draws once when two owners press the button at the same moment', () => {
		// Review Focus 1. The symptom of getting this wrong is not an error, it is
		// a group arguing about which film was really drawn.
		openFilm(ada, 'Dune');
		openFilm(grace, 'Arrival');
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });

		const first = drawForNight(db, id, ada);
		const second = drawForNight(db, id, ada);

		expect(first.ok).toBe(true);
		expect(second).toEqual({ ok: false, reason: 'not_scheduled' });
		// And exactly one film left the pool.
		const drawn = listPool(db, groupId, ada).filter((e) => e.status === 'drawn');
		expect(drawn).toHaveLength(1);
	});

	it('records every candidate and the seed in an append-only log', () => {
		openFilm(ada, 'Dune');
		openFilm(grace, 'Arrival');
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);

		const row = db
			.select({ log: movieNights.drawLog, seed: movieNights.drawSeed })
			.from(movieNights)
			.where(eq(movieNights.id, id))
			.get();
		const log = row?.log as DrawLogEntry[];
		expect(log).toHaveLength(1);
		expect(log[0].candidates).toHaveLength(2);
		expect(log[0].seed).toBeGreaterThanOrEqual(0);
		expect(String(row?.seed)).toBe(String(log[0].seed));
	});

	it('leaves a departed member’s film in the pool but out of the draw', () => {
		// Review Focus 2. The draw draws people; somebody who left is not a person
		// who can take a turn. Their film stays visible as history.
		openFilm(grace, 'Arrival');
		leaveGroup(db, grace, groupId);
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });

		expect(drawForNight(db, id, ada)).toEqual({ ok: false, reason: 'no_candidates' });
		expect(listPool(db, groupId, ada).map((e) => e.title)).toContain('Arrival');
	});

	it('counts only watched nights in the fairness window', () => {
		// The Global Constraint, and the easiest thing here to get wrong. A night
		// that was drawn but never watched must not cost anybody their turn.
		openFilm(ada, 'Dune');
		const drawnOnly = scheduleNight(db, {
			groupId,
			userId: ada,
			scheduledAt: LATER,
			location: null
		});
		drawForNight(db, drawnOnly, ada);

		// Ada's film is drawn but the night is not watched, so her weight must
		// still be the maximum.
		openFilm(ada, 'Arrival');
		expect(candidatesFor(db, groupId).find((c) => c.userId === ada)?.watchedInWindow).toBe(0);
	});

	it('defines every weight in a group with fewer than ten nights', () => {
		// Review Focus 3. A group in its first month has three nights, not ten.
		openFilm(ada, 'Dune');
		const candidates = candidatesFor(db, groupId);
		expect(candidates).toHaveLength(1);
		expect(Number.isFinite(candidates[0].watchedInWindow)).toBe(true);
	});

	it('treats a newcomer exactly like a member skipped for the whole window', () => {
		// As far as the app can tell both have been waiting, and both should
		// go next. Ada's one watched film is eleven nights back, outside
		// the ten-night window; Alan joins afterwards with no history at all.
		for (let i = 0; i <= 10; i++) {
			openFilm(i === 0 ? ada : grace, `Film ${i}`);
			const at = new Date(LATER.getTime() + i * 24 * 60 * 60 * 1000);
			const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: at, location: null });
			drawForNight(db, id, ada);
			markWatched(db, id, ada);
		}
		const alan = createUser(db, {
			username: 'alan',
			displayName: 'Alan',
			passwordHash: 'scrypt$placeholder$placeholder'
		}).id;
		addMember(db, alan, groupId);
		openFilm(ada, 'Dune');
		openFilm(alan, 'Arrival');

		const weights = candidatesFor(db, groupId);
		expect(weights.find((c) => c.userId === ada)?.watchedInWindow).toBe(0);
		expect(weights.find((c) => c.userId === alan)?.watchedInWindow).toBe(0);
	});
});

describe('drawNight', () => {
	it('draws with by: null and no owner check', () => {
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });

		const outcome = drawNight(db, id, null);

		expect(outcome).toMatchObject({ ok: true, title: 'Dune' });
		const log = db
			.select({ log: movieNights.drawLog })
			.from(movieNights)
			.where(eq(movieNights.id, id))
			.get()?.log as DrawLogEntry[];
		expect(log[0].by).toBeNull();
	});
});

describe('cancelNight', () => {
	it('releases the drawn film back into the pool', () => {
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);

		expect(cancelNight(db, id, ada)).toBe(true);
		expect(nightDetail(db, id, ada)?.status).toBe('cancelled');
		expect(listPool(db, groupId, ada).find((e) => e.title === 'Dune')?.status).toBe('open');
	});

	it('does not cost the member their turn', () => {
		// A night that never happened must not cost a member their turn.
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		cancelNight(db, id, ada);

		expect(candidatesFor(db, groupId).find((c) => c.userId === ada)?.watchedInWindow).toBe(0);
	});

	it('refuses a non-owner', () => {
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		expect(() => cancelNight(db, id, grace)).toThrow();
	});

	it('refuses a night that has already been watched, leaving the film alone', () => {
		// A watched night's film must never be released — the fairness window's
		// per-suggestion counting depends on it.
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		markWatched(db, id, ada);

		expect(cancelNight(db, id, ada)).toBe(false);
		expect(nightDetail(db, id, ada)?.status).toBe('watched');
		expect(listPool(db, groupId, ada).find((e) => e.title === 'Dune')?.status).toBe('drawn');
	});
});

describe('markWatched', () => {
	it('moves the night to watched and starts counting the film', () => {
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);

		const before = Date.now();
		expect(markWatched(db, id, ada)).toBe(true);
		expect(nightDetail(db, id, ada)?.status).toBe('watched');
		const { watchedAt } = db
			.select({ watchedAt: movieNights.watchedAt })
			.from(movieNights)
			.where(eq(movieNights.id, id))
			.get()!;
		// created_at-style columns have one-second precision.
		expect(watchedAt!.getTime()).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);

		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Arrival' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		expect(candidatesFor(db, groupId).find((c) => c.userId === ada)?.watchedInWindow).toBe(1);
	});

	it('refuses a night with no film drawn', () => {
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		expect(markWatched(db, id, ada)).toBe(false);
		expect(nightDetail(db, id, ada)?.status).toBe('scheduled');
	});
});

describe('redraw', () => {
	it('releases the first film, picks again, and keeps both in the log', () => {
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		addSuggestion(db, {
			groupId,
			userId: grace,
			movie: { title: 'Arrival' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);

		const again = redraw(db, id, ada);
		expect(again.ok).toBe(true);

		const log = db
			.select({ log: movieNights.drawLog })
			.from(movieNights)
			.where(eq(movieNights.id, id))
			.get()?.log as DrawLogEntry[];
		expect(log).toHaveLength(2);
		expect(log[1].reason).toBeUndefined();
		// Exactly one film is drawn: the first was released.
		expect(listPool(db, groupId, ada).filter((e) => e.status === 'drawn')).toHaveLength(1);
	});

	it('permits the override exactly once', () => {
		for (const title of ['Dune', 'Arrival', 'Solaris']) {
			addSuggestion(db, {
				groupId,
				userId: ada,
				movie: { title },
				settings: DEFAULT_GROUP_SETTINGS
			});
		}
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		expect(redraw(db, id, ada).ok).toBe(true);
		expect(redraw(db, id, ada)).toEqual({ ok: false, reason: 'redraw_used' });
	});

	it('refuses when only one film exists rather than appearing to reroll', () => {
		// Review Focus 4. Re-drawing a one-film pool can only return that film, and
		// pretending otherwise is worse than saying so.
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		expect(redraw(db, id, ada)).toEqual({ ok: false, reason: 'sole_suggestion' });
	});

	it('refuses a night that has already been watched', () => {
		// A watched night's film must never be released, so a re-draw is refused
		// the same as any other transition off 'watched'.
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		addSuggestion(db, {
			groupId,
			userId: grace,
			movie: { title: 'Arrival' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		markWatched(db, id, ada);

		expect(redraw(db, id, ada)).toEqual({ ok: false, reason: 'not_scheduled' });
		expect(nightDetail(db, id, ada)?.status).toBe('watched');
	});

	it('rolls back completely when the release leaves nothing to redraw into', () => {
		// R3 (controller ruling): a re-draw that fails after changing state must
		// undo everything it did. Grace leaves after the first draw, so once her
		// film is released it is no longer eligible either — the redraw must fail
		// and leave the night exactly as it was: 'drawn', same film, log of 1.
		addSuggestion(db, {
			groupId,
			userId: grace,
			movie: { title: 'Arrival' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		leaveGroup(db, grace, groupId);

		expect(redraw(db, id, ada)).toEqual({
			ok: false,
			reason: 'sole_suggestion'
		});

		const detail = nightDetail(db, id, ada);
		expect(detail?.status).toBe('drawn');
		expect(detail?.drawnTitle).toBe('Arrival');

		const log = db
			.select({ log: movieNights.drawLog })
			.from(movieNights)
			.where(eq(movieNights.id, id))
			.get()?.log as DrawLogEntry[];
		expect(log).toHaveLength(1);
	});
	it('never re-draws the film it just released', () => {
		// R12. Two films, equal weights: without the exclusion the re-draw returns
		// the released film half the time, so thirty rounds all but guarantee it.
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		addSuggestion(db, {
			groupId,
			userId: grace,
			movie: { title: 'Arrival' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		for (let i = 0; i < 30; i++) {
			const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
			const first = drawForNight(db, id, ada);
			const again = redraw(db, id, ada);
			if (!first.ok || !again.ok) throw new Error('draw failed');
			expect(again.suggestionId).not.toBe(first.suggestionId);
			// Cancelling releases the film and costs nobody a turn: a clean next round.
			cancelNight(db, id, ada);
		}
	});

	it('records who drew each time and leaves the first result intact', () => {
		// R13.
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		addSuggestion(db, {
			groupId,
			userId: grace,
			movie: { title: 'Arrival' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		const first = drawForNight(db, id, ada);
		if (!first.ok) throw new Error('draw failed');
		expect(nightDetail(db, id, grace)?.redrawUsed).toBe(false);

		redraw(db, id, ada);
		const log = db
			.select({ log: movieNights.drawLog })
			.from(movieNights)
			.where(eq(movieNights.id, id))
			.get()?.log as DrawLogEntry[];
		expect(log.map((e) => e.by)).toEqual([ada, ada]);
		expect(log[0].pickedSuggestionId).toBe(first.suggestionId);
		expect(log[0].reason).toBeUndefined();
		expect(log[1].reason).toBeUndefined();
		expect(nightDetail(db, id, grace)?.redrawUsed).toBe(true);

		// A redraw from before reasons were dropped still reads as a redraw.
		db.update(movieNights)
			.set({ drawLog: [log[0], { ...log[1], reason: 'seen it' }] })
			.where(eq(movieNights.id, id))
			.run();
		expect(nightDetail(db, id, grace)?.redrawUsed).toBe(true);
	});
});

describe('what the night page is told about the draw', () => {
	function film(userId: string, title: string) {
		addSuggestion(db, { groupId, userId, movie: { title }, settings: DEFAULT_GROUP_SETTINGS });
	}

	it('says a lone suggestion won without dice, and not when there was a choice', () => {
		film(ada, 'Dune');
		const lone = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, lone, ada);
		expect(nightDetail(db, lone, ada)?.onlyCandidate).toBe(true);

		film(ada, 'Arrival');
		film(ada, 'Solaris');
		const choice = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, choice, ada);
		// One person with two films is still a roll of the dice.
		expect(nightDetail(db, choice, ada)?.onlyCandidate).toBe(false);
	});

	it('marks a film whose suggester has since become the former-member placeholder', () => {
		film(grace, 'Arrival');
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		expect(nightDetail(db, id, ada)?.drawnByFormer).toBe(false);

		reassignToFormerMember(db, grace);
		expect(nightDetail(db, id, ada)?.drawnByFormer).toBe(true);
	});

	it('reports when the one permitted re-draw is spent', () => {
		film(ada, 'Dune');
		film(grace, 'Arrival');
		const id = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		drawForNight(db, id, ada);
		expect(nightDetail(db, id, ada)?.redrawUsed).toBe(false);
		redraw(db, id, ada);
		expect(nightDetail(db, id, ada)?.redrawUsed).toBe(true);
	});
});

describe('isResultVisible', () => {
	const at = new Date('2030-01-01T20:00:00Z');
	const drawn = { status: 'drawn', scheduledAt: at };
	const surprise = { ...DEFAULT_GROUP_SETTINGS, resultVisible: 'on_night' as const };
	it('always shows the film when the group reveals immediately', () => {
		expect(isResultVisible(DEFAULT_GROUP_SETTINGS, drawn, new Date('2029-12-31T00:00:00Z'))).toBe(
			true
		);
	});
	it('hides it until the night when the group keeps it a surprise', () => {
		expect(isResultVisible(surprise, drawn, new Date('2030-01-01T19:59:59Z'))).toBe(false);
		expect(isResultVisible(surprise, drawn, at)).toBe(true);
	});
	it('shows it once the night is marked watched, even before it starts', () => {
		const watched = { status: 'watched', scheduledAt: at };
		expect(isResultVisible(surprise, watched, new Date('2029-12-31T00:00:00Z'))).toBe(true);
	});
});

describe('unrevealedDrawnIds', () => {
	beforeEach(() => {
		db.update(groups)
			.set({ settings: { ...DEFAULT_GROUP_SETTINGS, resultVisible: 'on_night' } })
			.where(eq(groups.id, groupId))
			.run();
	});

	it('lists films drawn for nights still to come, and only those', () => {
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const future = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		const drawn = drawForNight(db, future, ada);
		if (!drawn.ok) throw new Error('draw failed');

		expect([...unrevealedDrawnIds(db, groupId, new Date())]).toEqual([drawn.suggestionId]);
		expect(unrevealedDrawnIds(db, groupId, new Date(LATER.getTime() + 1000)).size).toBe(0);

		// Nothing is a secret in a group that reveals immediately.
		db.update(groups).set({ settings: DEFAULT_GROUP_SETTINGS }).where(eq(groups.id, groupId)).run();
		expect(unrevealedDrawnIds(db, groupId, new Date()).size).toBe(0);
	});

	it('reveals a film once its night is marked watched, even before it starts', () => {
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		const future = scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
		const drawn = drawForNight(db, future, ada);
		if (!drawn.ok) throw new Error('draw failed');
		markWatched(db, future, ada);

		expect(unrevealedDrawnIds(db, groupId, new Date()).size).toBe(0);
	});
});

describe('drawing from the people coming', () => {
	let lin: string;
	beforeEach(() => {
		lin = createUser(db, { username: 'lin', displayName: 'Lin', passwordHash: 'x' }).id;
		addMember(db, lin, groupId);
	});
	const film = (userId: string, title: string) => {
		const r = addSuggestion(db, {
			groupId,
			userId,
			movie: { title },
			settings: DEFAULT_GROUP_SETTINGS
		});
		if (!r.ok) throw new Error(r.reason);
		return r.suggestionId;
	};
	const night = () =>
		scheduleNight(db, { groupId, userId: ada, scheduledAt: LATER, location: null });
	const lastLog = (id: string) =>
		(
			db.select({ log: movieNights.drawLog }).from(movieNights).where(eq(movieNights.id, id)).get()
				?.log as DrawLogEntry[]
		).at(-1)!;

	it('only draws films of members who said yes; maybe and no are left out', () => {
		// Twenty draws: without the rule each would pick grace or lin two times in three.
		// Their films are never drawn, so they stay open across all twenty.
		film(grace, 'Grace');
		film(lin, 'Lin');
		for (let i = 0; i < 20; i++) {
			film(ada, `Ada ${i}`);
			const id = night();
			respond(db, id, ada, 'yes');
			respond(db, id, grace, 'maybe');
			respond(db, id, lin, 'no');
			expect(drawNight(db, id, null)).toMatchObject({ ok: true });
			expect(lastLog(id)).toMatchObject({ pickedUserId: ada, from: 'coming' });
			expect(lastLog(id).candidates.map((c) => c.userId)).toEqual([ada]);
		}
	});

	it("falls back to everyone's films when nobody coming has one", () => {
		film(grace, 'Arrival');
		const id = night();
		respond(db, id, ada, 'yes');
		expect(drawNight(db, id, null)).toMatchObject({ ok: true, title: 'Arrival' });
		expect(lastLog(id)).toMatchObject({ pickedUserId: grace, from: 'everyone' });
	});

	it('falls back too when nobody answered at all', () => {
		film(grace, 'Arrival');
		const id = night();
		expect(drawNight(db, id, null)).toMatchObject({ ok: true });
		expect(lastLog(id).from).toBe('everyone');
	});

	it("falls back on a redraw when the coming member's only film was just released", () => {
		film(ada, 'Dune');
		film(grace, 'Arrival');
		const id = night();
		respond(db, id, ada, 'yes');
		drawForNight(db, id, ada);
		expect(lastLog(id)).toMatchObject({ pickedUserId: ada, from: 'coming' });
		expect(redraw(db, id, ada)).toMatchObject({ ok: true, title: 'Arrival' });
		expect(lastLog(id)).toMatchObject({ pickedUserId: grace, from: 'everyone' });
	});

	it('counts yes answers given after the first draw on a redraw', () => {
		film(ada, 'Dune');
		film(grace, 'Arrival');
		film(grace, 'Solaris');
		film(lin, 'Heat');
		const id = night();
		respond(db, id, ada, 'yes');
		drawForNight(db, id, ada);
		respond(db, id, grace, 'yes');
		expect(redraw(db, id, ada)).toMatchObject({ ok: true });
		expect(lastLog(id)).toMatchObject({ pickedUserId: grace, from: 'coming' });
	});
});

describe('a night run by its organizer', () => {
	let lin: string;
	let id: string;

	beforeEach(() => {
		lin = createUser(db, {
			username: 'lin',
			displayName: 'Lin',
			passwordHash: 'scrypt$placeholder$placeholder'
		}).id;
		addMember(db, lin, groupId);
		addSuggestion(db, {
			groupId,
			userId: ada,
			movie: { title: 'Dune' },
			settings: DEFAULT_GROUP_SETTINGS
		});
		id = scheduleNight(db, { groupId, userId: grace, scheduledAt: LATER, location: null });
	});

	it('lets the organizer draw and mark it watched', () => {
		expect(drawForNight(db, id, grace).ok).toBe(true);
		expect(markWatched(db, id, grace)).toBe(true);
	});

	it('refuses every other member', () => {
		expect(() => drawForNight(db, id, lin)).toThrow();
		expect(() => cancelNight(db, id, lin)).toThrow();
		expect(nightDetail(db, id, lin)?.status).toBe('scheduled');
	});

	it('lets the owner step in', () => {
		expect(drawForNight(db, id, ada).ok).toBe(true);
		expect(redraw(db, id, ada)).toEqual({ ok: false, reason: 'sole_suggestion' }); // permitted, nothing else to draw
		expect(cancelNight(db, id, ada)).toBe(true);
	});

	it('falls to the owner once the organizer leaves', () => {
		leaveGroup(db, grace, groupId);
		expect(() => cancelNight(db, id, grace)).toThrow();
		expect(nightDetail(db, id, ada)?.organizerName).toBeNull();
		expect(cancelNight(db, id, ada)).toBe(true);
	});
});
