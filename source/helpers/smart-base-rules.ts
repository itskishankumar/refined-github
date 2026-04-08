import {CachedValue} from 'webext-storage-cache';

type BaseTally = {hits: number; lastUsed: number};

type ExactRule = {
	bases: Record<string, BaseTally>;
};

export type RepoRules = {
	exact: Record<string, ExactRule>;
};

type Store = Record<string, RepoRules>;

const storage = new CachedValue<Store>('smart-base');

async function load(): Promise<Store> {
	return (await storage.get()) ?? {};
}

async function save(data: Store): Promise<void> {
	await storage.set(data);
}

function emptyRepo(): RepoRules {
	return {exact: {}};
}

// Pick the base with the most hits; tie-break by most recently used.
function pickWinningBase(rule: ExactRule): {base: string; tally: BaseTally} | undefined {
	let winner: {base: string; tally: BaseTally} | undefined;
	for (const [base, tally] of Object.entries(rule.bases)) {
		if (
			!winner
			|| tally.hits > winner.tally.hits
			|| (tally.hits === winner.tally.hits && tally.lastUsed > winner.tally.lastUsed)
		) {
			winner = {base, tally};
		}
	}

	return winner;
}

export type Suggestion = {base: string; confidence: 'exact'};

export async function findRuleMatch(repoNwo: string, source: string): Promise<Suggestion | undefined> {
	const data = await load();
	const repo = data[repoNwo];
	if (!repo) return undefined;

	const exact = repo.exact[source];
	if (!exact) return undefined;

	const winner = pickWinningBase(exact);
	if (!winner) return undefined;

	return {base: winner.base, confidence: 'exact'};
}

export type Observation = {source: string; base: string; timestamp: number};

// Replace this repo's exact rules with tallies aggregated from a list of
// observations. Idempotent — running it twice with the same inputs gives the
// same result. Use this for backfill from PR history; running backfill on
// every session won't inflate hit counts.
export async function replaceRepoRulesFromObservations(
	repoNwo: string,
	observations: readonly Observation[],
): Promise<void> {
	const exact: Record<string, ExactRule> = {};
	for (const {source, base, timestamp} of observations) {
		const rule = exact[source] ?? {bases: {}};
		const tally = rule.bases[base] ?? {hits: 0, lastUsed: 0};
		tally.hits += 1;
		if (timestamp > tally.lastUsed) {
			tally.lastUsed = timestamp;
		}

		rule.bases[base] = tally;
		exact[source] = rule;
	}

	const data = await load();
	data[repoNwo] = {exact};
	await save(data);
}
