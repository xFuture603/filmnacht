import { and, eq } from 'drizzle-orm';
import type { DB } from './db/client';
import { movies, suggestions } from './db/schema';
import { unrevealedDrawnIds } from './nights';
import { listPool } from './suggestions';

/**
 * The pool as members see it. A film drawn as a surprise stays in it, looking open,
 * until its night starts: badging it "drawn" or leaving it out would both give it
 * away.
 */
export function visiblePool(db: DB, groupId: string, viewerId: string, now = new Date()) {
	const secret = unrevealedDrawnIds(db, groupId, now);
	return listPool(db, groupId, viewerId).map((entry) =>
		secret.has(entry.suggestionId) ? { ...entry, status: 'open' as const, night: null } : entry
	);
}

/**
 * A film's page exists exactly while the pool lists it: the same rule, so a page
 * that is gone can never give away a surprise the pool is keeping.
 */
export function pooledFilm(
	db: DB,
	groupId: string,
	viewerId: string,
	suggestionId: string,
	now = new Date()
) {
	const listed = visiblePool(db, groupId, viewerId, now).some(
		(entry) => entry.suggestionId === suggestionId
	);
	if (!listed) return null;
	const row = db
		.select({
			tmdbId: movies.tmdbId,
			title: movies.title,
			year: movies.year,
			posterUrl: movies.posterUrl,
			runtime: movies.runtime,
			genres: movies.genres,
			tmdbRating: movies.tmdbRating
		})
		.from(suggestions)
		.innerJoin(movies, eq(movies.id, suggestions.movieId))
		.where(and(eq(suggestions.id, suggestionId), eq(suggestions.groupId, groupId)))
		.get();
	return row ? { ...row, genres: row.genres ?? [] } : null;
}

/**
 * All that a signed-out visitor's link preview gets: the film's title and poster,
 * by the same rule as its page, so it can't give away a surprise either. Nothing
 * about the group, its members or how they voted.
 */
export function filmPreview(db: DB, groupId: string, suggestionId: string) {
	const film = pooledFilm(db, groupId, '', suggestionId);
	return film && previewOf(film);
}

/** Exactly what a link preview may show of a film. */
export function previewOf(film: { title: string; year: number | null; posterUrl: string | null }) {
	return {
		title: film.year ? `${film.title} (${film.year})` : film.title,
		image: film.posterUrl
	};
}
